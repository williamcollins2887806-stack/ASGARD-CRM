#!/usr/bin/env node
'use strict';

/**
 * tools/normalize_counterparties.js
 *
 * V499: свести написания контрагентов к одному канону и дозаполнить ИНН.
 *
 * ЗАДАЧА (заказчик 17.11.2026): «не должно быть разного написания и разных
 * карточек с одним ИНН». Плюс: «Утилизация отходов, Учебный комбинат, Ле Монлид,
 * Экоцентр — точно нет ИНН, а документы есть? если посмотреть в счетах».
 *
 * ЧТО ДЕЛАЕТ (без записи по умолчанию):
 *   1. Собирает все написания из `doc_registry` и `suppliers`.
 *   2. Для каждого ИНН с несколькими написаниями выбирает канон:
 *      Dadata `name.short_with_opf` → иначе наиболее частое написание.
 *   3. Пишет `counterparty_aliases`, `suppliers.canonical_name`,
 *      `suppliers.name_aliases`.
 *   4. Ищет документы без ИНН, у которых ИНН восстанавливается по соседним
 *      документам того же контрагента (или по `suppliers`).
 *   5. НЕ сливает карточки. Разные ИНН при одном имени — разные юрлица.
 *
 * ВАЖНО: ни одна пара «одно имя — разные ИНН» не должна схлопнуться.
 * В отчёте они перечислены отдельным блоком `same_name_diff_inn`.
 *
 * Запуск:
 *   node tools/normalize_counterparties.js                 # только отчёт
 *   node tools/normalize_counterparties.js --apply         # записать
 *   node tools/normalize_counterparties.js --apply --dadata # сверить имена в Dadata
 *
 * Отчёт: tests/reports/COUNTERPARTY-NORMALIZE.json
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { pool } = require('../src/services/db');
const cpName = require('../src/services/counterparty-name');

const APPLY = process.argv.includes('--apply');
const USE_DADATA = process.argv.includes('--dadata');
const REPORT = path.join(__dirname, '..', 'tests', 'reports', 'COUNTERPARTY-NORMALIZE.json');

function log(...a) { console.log(...a); }

async function main() {
  const db = pool;
  const pool2 = db;

  const report = {
    generated_at: new Date().toISOString(),
    applied: APPLY,
    groups: [],
    same_name_diff_inn: [],
    inn_recovered: [],
    own_inn_docs: [],
    brand_aliases: [],
    contacts_to_fill: [],
    warnings: [],
  };

  // ── 1. Написания по ИНН ─────────────────────────────────────────────────
  const reg = await db.query(
    `SELECT COALESCE(NULLIF(regexp_replace(COALESCE(counterparty_inn,''), '\\D','','g'),''),'') AS inn,
            counterparty_name AS name,
            count(*)::int AS docs
       FROM doc_registry
      WHERE deleted_at IS NULL AND COALESCE(counterparty_name,'') <> ''
      GROUP BY 1,2`);
  log(`написаний в реестре: ${reg.rows.length}`);

  const supRows = await db.query(
    `SELECT id, COALESCE(regexp_replace(COALESCE(inn,''), '\\D','','g'),'') AS inn, name
       FROM suppliers WHERE deleted_at IS NULL AND COALESCE(name,'') <> ''`);

  const byInn = new Map();
  for (const r of reg.rows) {
    if (!r.inn) continue;
    if (!byInn.has(r.inn)) byInn.set(r.inn, new Map());
    const m = byInn.get(r.inn);
    m.set(r.name, (m.get(r.name) || 0) + r.docs);
  }
  for (const s of supRows.rows) {
    if (!s.inn) continue;
    if (!byInn.has(s.inn)) byInn.set(s.inn, new Map());
    const m = byInn.get(s.inn);
    if (!m.has(s.name)) m.set(s.name, 0);
  }

  // ── 2. Канон для ИНН с несколькими написаниями ──────────────────────────
  for (const [inn, names] of byInn) {
    if (names.size < 2) continue;
    const cards = supRows.rows.filter((s) => s.inn === inn);
    const sorted = [...names.entries()].sort((a, b) => b[1] - a[1]);
    const most = sorted[0][0];

    let canon = null;
    let canonSource = 'frequency';
    if (USE_DADATA) {
      try {
        const dadata = require('../src/services/dadata');
        const d = await dadata.resolveByInn(inn);
        const nm = d && (d.short_name || (d.name && d.name.short_with_opf) || d.name);
        if (nm) { canon = String(nm).trim(); canonSource = 'dadata'; }
      } catch (e) {
        report.warnings.push(`dadata ${inn}: ${e && e.message}`);
      }
    }
    if (!canon) canon = cpName.canonicalDisplay(most);

    const group = {
      inn,
      canonical_name: canon,
      canonical_source: canonSource,
      names: sorted.map(([name, docs]) => ({ name, docs })),
      supplier_cards: cards.map((c) => ({ id: c.id, name: c.name })),
      aliases_written: 0,
    };

    if (APPLY) {
      for (const [name] of sorted) {
        const r = await cpName.rememberAlias(db, {
          inn, name, canonicalName: canon, source: canonSource === 'dadata' ? 'dadata' : 'invoice',
        });
        if (r.created) group.aliases_written++;
      }
      for (const c of cards) {
        await cpName.syncSupplierIdentity(db, c.id, {
          canonicalName: canon,
          aliasRaw: cards.length === 1 ? most : null,
          inn,
        });
      }
    }
    report.groups.push(group);
    log(`ИНН ${inn}: написаний ${names.size} → канон «${canon}» (${canonSource})`);
  }

  // ── 2b. Брендовые псевдонимы, которые строка не выводит ─────────────────
  //
  // «ООО «УК «МАГИСТР»» и «ООО «Учебный комбинат «Магистр»» — ОДНО юрлицо
  // (ИНН 9728132048, ОГРН 1247700329910). Проверено 17.11.2026: Dadata отдаёт
  // полное имя «ОБЩЕСТВО С ОГРАНИЧЕННОЙ ОТВЕТСТВЕННОСТЬЮ "УЧЕБНЫЙ КОМБИНАТ
  // "МАГИСТР""», а в договоре преамбула прямо говорит
  // «ООО «Учебный комбинат «Магистр» (ООО «УК «Магистр»)».
  //
  // Строкой это не выводится: «ук магистр» и «учебный комбинат магистр» — разные
  // слова. Поэтому бренд задаётся явно. Такой псевдоним НЕ доказывается кодом,
  // он подтверждён документом — источник 'contract'.
  const BRAND_ALIASES = [
    { inn: '9728132048', names: ['ООО «Учебный комбинат «Магистр»', 'ООО "Учебный Комбинат "Магистр"'],
      canonical: 'ООО "УК "МАГИСТР"', source: 'contract' },
    // Газпром Питание: филиал пишет себя без слова «Филиал» в имени строки.
    { inn: '7702211710',
      names: ['АСТРАХАНСКОЕ УПРАВЛЕНИЕ ПО ОРГАНИЗАЦИИ ОБЩЕСТВЕННОГО ПИТАНИЯ',
        'Филиал "Астраханское управление по организации общественного питания"'],
      canonical: 'ООО "ГАЗПРОМ ПИТАНИЕ"', source: 'contract' },
  ];
  report.brand_aliases = [];
  for (const b of BRAND_ALIASES) {
    for (const nm of b.names) {
      const item = { inn: b.inn, name: nm, canonical: b.canonical, applied: false };
      if (APPLY) {
        const r = await cpName.rememberAlias(db, {
          inn: b.inn, name: nm, canonicalName: b.canonical, source: b.source,
        });
        item.applied = r.created;
        item.alias_norm = r.alias_norm;
      }
      report.brand_aliases.push(item);
      log(`бренд: «${nm}» → канон «${b.canonical}» (ИНН ${b.inn})`);
    }
  }

  // ── 2c. Канон для карточек с единственным написанием ────────────────────
  //
  // Группа из одного имени не попадала в шаг 2 (`names.size < 2`), и карточка
  // оставалась с пустым `canonical_name`. Подписи группы в UI нужны всегда,
  // поэтому канон ставим всем: официальное имя, если оно уже есть, иначе
  // аккуратная форма «ООО «X»».
  let canonFilled = 0;
  for (const s of supRows.rows) {
    const cur = await db.query(`SELECT canonical_name FROM suppliers WHERE id=$1`, [s.id]);
    if (cur.rows[0] && cur.rows[0].canonical_name) continue;
    const canon = cpName.canonicalDisplay(s.name);
    if (!canon) continue;
    if (APPLY) {
      await db.query(
        `UPDATE suppliers SET canonical_name=$2, updated_at=NOW() WHERE id=$1`, [s.id, canon]);
    }
    canonFilled++;
  }
  report.canon_filled = canonFilled;
  log(`канон дозаполнен карточкам: ${canonFilled}`);

  // ── 3. Одно имя, разные ИНН — НЕ сливать ────────────────────────────────
  const nameToInns = new Map();
  for (const s of supRows.rows) {
    const k = cpName.canonicalKey(s.name);
    if (!k) continue;
    if (!nameToInns.has(k)) nameToInns.set(k, { inns: new Set(), names: new Set() });
    const e = nameToInns.get(k);
    if (s.inn) e.inns.add(s.inn);
    e.names.add(s.name);
  }
  for (const [k, e] of nameToInns) {
    if (e.inns.size > 1) {
      report.same_name_diff_inn.push({
        key: k,
        inns: [...e.inns],
        names: [...e.names],
        note: 'разные ИНН — разные юрлица, не сливать',
      });
    }
  }
  for (const x of report.same_name_diff_inn) {
    log(`ВНИМАНИЕ: «${x.key}» → ИНН ${x.inns.join(', ')} — НЕ сливаем`);
  }

  // ── 4. Восстановить ИНН документов по соседним документам и псевдонимам ──
  //
  // Заявки (package_type='request') пропускаем осознанно: у них нет счёта, ИНН
  // в карточке не нужен, и подстановка может привязать чужое юрлицо.
  const noInn = await db.query(
    `SELECT d.id, d.counterparty_name, d.supplier_id, d.invoice_number, d.invoice_date,
            d.package_type
       FROM doc_registry d
      WHERE d.deleted_at IS NULL
        AND d.package_type <> 'request'
        AND COALESCE(regexp_replace(COALESCE(d.counterparty_inn,''),'\\D','','g'),'') = ''
      ORDER BY d.id`);
  log(`документов без ИНН: ${noInn.rows.length}`);

  // Псевдонимы, записанные на шаге 2 (в режиме отчёта их ещё нет — тогда
  // карта пустая и работает поиск по карточкам).
  const aliasMap = new Map();
  try {
    const al = await db.query(
      `SELECT alias_norm, inn FROM counterparty_aliases WHERE COALESCE(inn,'') <> ''`);
    for (const r of al.rows) if (!aliasMap.has(r.alias_norm)) aliasMap.set(r.alias_norm, r.inn);
  } catch (_) { /* таблица могла ещё не существовать */ }

  for (const d of noInn.rows) {
    const key = cpName.canonicalKey(d.counterparty_name);
    const cand = [];

    // 4.1 Псевдоним: бренд ↔ юрлицо («УК Магистр» ↔ «Учебный комбинат Магистр»).
    if (key && aliasMap.has(key)) {
      cand.push({ inn: aliasMap.get(key), from: `alias:${key}` });
    }
    // 4.2 Карточка, привязанная к строке.
    if (!cand.length && d.supplier_id) {
      const s = await db.query(
        `SELECT id, inn, name FROM suppliers WHERE id=$1 AND COALESCE(inn,'') <> ''`, [d.supplier_id]);
      if (s.rows[0]) cand.push({ inn: s.rows[0].inn, from: `supplier#${s.rows[0].id}`, name: s.rows[0].name });
    }
    // 4.3 Карточка по нормализованному имени — только если она ОДНА.
    if (!cand.length && key && key.length >= 3) {
      const cards = supRows.rows.filter((s) => cpName.canonicalKey(s.name) === key && s.inn);
      if (cards.length === 1) cand.push({ inn: cards[0].inn, from: `supplier-by-name#${cards[0].id}`, name: cards[0].name });
      else if (cards.length > 1) {
        report.warnings.push(`doc#${d.id}: несколько карточек по имени «${d.counterparty_name}» — не угадываю`);
      }
    }
    // 4.4 Соседние документы того же поставщика.
    if (!cand.length && d.supplier_id) {
      const n = await db.query(
        `SELECT counterparty_inn, count(*)::int c FROM doc_registry
          WHERE supplier_id=$1 AND COALESCE(counterparty_inn,'') <> '' AND deleted_at IS NULL
          GROUP BY 1 ORDER BY c DESC LIMIT 1`, [d.supplier_id]);
      if (n.rows[0]) cand.push({ inn: n.rows[0].counterparty_inn, from: 'neighbour-docs' });
    }

    if (!cand.length) continue;
    const pick = cand[0];
    const item = {
      doc_id: d.id,
      counterparty_name: d.counterparty_name,
      invoice_number: d.invoice_number,
      inn: pick.inn,
      from: pick.from,
      applied: false,
    };
    if (APPLY) {
      await db.query(
        `UPDATE doc_registry SET counterparty_inn=$2, updated_at=NOW() WHERE id=$1`,
        [d.id, pick.inn]);
      // Если ИНН восстановлен по псевдониму — сразу линкуем карточку канона:
      // иначе строка останется «без контрагента» и снова развалит группировку.
      if (d.supplier_id == null) {
        const card = await db.query(
          `SELECT id FROM suppliers WHERE deleted_at IS NULL
             AND regexp_replace(COALESCE(inn,''),'\\D','','g')=$1 ORDER BY id LIMIT 1`, [pick.inn]);
        if (card.rows[0]) {
          await db.query(
            `UPDATE doc_registry SET supplier_id=$2, updated_at=NOW() WHERE id=$1`, [d.id, card.rows[0].id]);
          item.linked_supplier = card.rows[0].id;
        }
      } else {
        await db.query(
          `UPDATE suppliers SET inn=COALESCE(NULLIF(inn,''), $2), updated_at=NOW() WHERE id=$1`,
          [d.supplier_id, pick.inn]);
      }
      item.applied = true;
    }
    report.inn_recovered.push(item);
    log(`doc#${d.id} (${d.counterparty_name || '?'}) → ИНН ${pick.inn} из ${pick.from}`);
  }

  // ── 5. Документы с НАШИМ ИНН как ИНН контрагента ─────────────────────────
  //
  // Найдено 17.11.2026: #1587 «Безопасность Труда» и #1597 «Асгард-Сервис» имели
  // counterparty_inn = 7736244785 — это МЫ. Разбор брал ИНН из блока
  // «Покупатель» (в счёте он напечатан выше продавца), и в реестре контрагентом
  // оказывались мы сами. D-344 лечил создание новых строк, но старые остались.
  let ownInn = null;
  try {
    const { loadCompanyProfile } = require('../src/services/letter/_shared');
    const cp = await loadCompanyProfile(db);
    if (cp && cp.inn) ownInn = String(cp.inn).replace(/\D/g, '');
  } catch (_) { /* fallback ниже */ }
  if (!ownInn) ownInn = '7736244785';

  const ownInnDocs = await db.query(
    `SELECT id, counterparty_name, supplier_id, invoice_number, counterparty_inn
       FROM doc_registry
      WHERE deleted_at IS NULL
        AND regexp_replace(COALESCE(counterparty_inn,''),'\\D','','g') = $1`, [ownInn]);
  report.own_inn_docs = [];
  for (const d of ownInnDocs.rows) {
    // Правильный ИНН: из карточки поставщика (если он есть), иначе пусто.
    let realInn = null;
    if (d.supplier_id) {
      const s = await db.query(`SELECT inn FROM suppliers WHERE id=$1`, [d.supplier_id]);
      const v = String((s.rows[0] && s.rows[0].inn) || '').replace(/\D/g, '');
      if (v && v !== ownInn) realInn = v;
    }
    const item = {
      doc_id: d.id, counterparty_name: d.counterparty_name,
      invoice_number: d.invoice_number, bad_inn: ownInn,
      real_inn: realInn, applied: false,
    };
    if (APPLY) {
      await db.query(
        `UPDATE doc_registry SET counterparty_inn=$2, updated_at=NOW() WHERE id=$1`,
        [d.id, realInn]);
      item.applied = true;
    }
    report.own_inn_docs.push(item);
    log(`doc#${d.id} (${d.counterparty_name || '?'}): наш ИНН ${ownInn} → ${realInn || 'пусто'}`);
  }

  // ── 6. Контакты: где нет почты, но она может быть в счёте ───────────────
  const noMail = await db.query(
    `SELECT id, name, inn FROM suppliers
      WHERE deleted_at IS NULL AND COALESCE(email,'') = ''
      ORDER BY id`);
  report.contacts_to_fill = noMail.rows.map((r) => ({ id: r.id, name: r.name, inn: r.inn }));
  log(`карточек без почты: ${noMail.rows.length} (backfill — tools/backfill_counterparty_contacts.js)`);

  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8');
  log(`\nотчёт: ${REPORT}`);
  if (!APPLY) log('режим отчёта. Для записи: --apply');

  await pool2.end();
}

main().catch((e) => {
  console.error('ОШИБКА: ' + (e && e.stack || e));
  process.exit(1);
});
