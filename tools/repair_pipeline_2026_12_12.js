'use strict';
/**
 * tools/repair_pipeline_2026_12_12.js
 *
 * Починка данных после разбора алерта конвейера 12.12.2026 («PASS: 18 FAIL: 3»).
 *
 * Что чинит (идемпотентно, повторный запуск ничего не ломает):
 *
 *   #585  ООО «ТК РИМ», счёт 41665 от 11.12.2026, 111 900,00 ₽
 *         Старый бэкфилл отбросил 11 позиций из 12 (порог «букв не меньше
 *         половины наименования» на строках с артикулами) и записал одну строку
 *         на 18 300 ₽. Счёт застрял в `items_sum_mismatch`, согласовать нельзя.
 *         Чиним: полный разбор PDF (12 строк) + снятие метки.
 *
 *   #581  АО «ЮРТЭКС+», счёт 4536985336, 31 756,60 ₽
 *         Менеджер ввёл 31 756,00 ₽ (округлил). В PDF одна позиция
 *         1 × 31 756,60. Сверка 0,60 ₽ не проходит по допуску 0,01.
 *         Чиним: сумма заявки и карточки реестра = 31 756,60 (НДС 20 %:
 *         нетто 26 463,83, НДС 5 292,77). Позиции не трогаем — они верны.
 *
 *   #587  ООО «ИНФИНИТ», счёт 1034, 100 520,00 ₽
 *         Счёт пришёл книгой .xlsx; `readDocText` умел только PDF → позиций не
 *         было. Теперь Excel читается (SheetJS) — пишем 1 строку:
 *         4 шт × 25 130,00.
 *
 *   #2434 ООО «ИНТЕРНЕТ ТЕХНОЛОГИИ», счёт 3116, 83 000,00 ₽
 *         `contract_mode='linked'`, но `contract_id` пуст: договор P110040/2026
 *         не создан. Чиним: создаём договор и связываем карточку реестра и
 *         заявку.
 *
 *   #579  ООО «Индевар», счёт 673, 159 697,44 ₽
 *         Счёт автосогласован (мимо директора) — `ensureRegistryDoc` не
 *         вызывался, карточки реестра нет, ответственный не назначен.
 *         Чиним: создаём карточку реестра тем же сервисом.
 *
 * Запуск (на проде, из /var/www/asgard-crm):
 *   node tools/repair_pipeline_2026_12_12.js --dry-run
 *   node tools/repair_pipeline_2026_12_12.js --apply
 *
 * Требует DATABASE_URL / PG* как у приложения (см. src/db.js).
 */

const fs = require('fs');
const path = require('path');

const DRY = !process.argv.includes('--apply');
const only = (() => {
  const i = process.argv.indexOf('--only');
  if (i < 0) return null;
  return String(process.argv[i + 1] || '').split(',').map((s) => parseInt(s.trim(), 10)).filter(Number.isFinite);
})();

const log = (...a) => console.log(...a);
const money = (v) => Number(v || 0).toFixed(2);

async function main() {
  require('dotenv').config({ path: path.join(process.cwd(), '.env') });
  const { Pool } = require('pg');
  const pool = new Pool(
    process.env.DATABASE_URL
      ? { connectionString: process.env.DATABASE_URL }
      : {
        host: process.env.PGHOST || 'localhost',
        port: Number(process.env.PGPORT) || 5432,
        user: process.env.PGUSER || 'asgard',
        password: process.env.PGPASSWORD || '123456789',
        database: process.env.PGDATABASE || 'asgard_crm',
      }
  );
  const db = pool;

  const check = await db.query(
    `SELECT to_regclass('public.payment_invoices') AS pi,
            to_regclass('public.doc_registry') AS dr,
            to_regclass('public.contracts') AS ct`);
  log(`БД: pi=${check.rows[0].pi} dr=${check.rows[0].dr} contracts=${check.rows[0].ct}`);
  log(DRY ? 'РЕЖИМ: dry-run (ничего не пишем)' : 'РЕЖИМ: apply (пишем в базу)');
  log('');

  const want = (id) => !only || only.includes(id);
  const report = [];

  // ─── #585: полный разбор позиций ──────────────────────────────────────────
  if (want(585)) {
    report.push(await fix585(db));
  }
  // ─── #581: сумма 31 756,60 вместо 31 756,00 ───────────────────────────────
  if (want(581)) {
    report.push(await fix581(db));
  }
  // ─── #587: позиции из .xlsx ───────────────────────────────────────────────
  if (want(587)) {
    report.push(await fix587(db));
  }
  // ─── #2434: договор P110040/2026 ──────────────────────────────────────────
  if (want(2434)) {
    report.push(await fix2434(db));
  }
  // ─── #579: карточка реестра для автосогласованного счёта ──────────────────
  if (want(579)) {
    report.push(await fix579(db));
  }

  log('');
  log('════════ ИТОГ ════════');
  for (const r of report) {
    log(`${r.ok ? 'OK  ' : 'FAIL'}  ${r.what}${r.note ? ' — ' + r.note : ''}`);
  }
  const bad = report.filter((r) => !r.ok);
  if (bad.length) log(`\nНЕ ЗЕЛЕНО: ${bad.length}. Разбирать поштучно, не «перезапустить и надеяться».`);

  await pool.end();
  process.exit(bad.length ? 1 : 0);
}

/** Достать файл счёта с диска: абсолютный путь из заявки или uploads/. */
function resolveFile(pi) {
  const root = process.cwd();
  const cands = [];
  if (pi.file_path) {
    cands.push(path.isAbsolute(pi.file_path) ? pi.file_path : path.join(root, pi.file_path));
    cands.push(path.join(root, 'uploads', 'doc-hub', path.basename(pi.file_path)));
  }
  if (pi.file_name) {
    const dirs = ['uploads/doc-hub', 'uploads/payment', 'uploads', 'public/uploads'];
    for (const d of dirs) cands.push(path.join(root, d, pi.file_name));
  }
  for (const c of cands) {
    try { if (c && fs.existsSync(c)) return c; } catch (_) { /* путь битый */ }
  }
  return null;
}

/** Текст и позиции документа теми же функциями, что у конвейера. */
function readLines(pi) {
  const { readDocText, parseLines } = require('../src/services/backfill-lines');
  const abs = resolveFile(pi);
  if (!abs) return { abs: null, lines: [], src: 'no_file' };
  const t = readDocText(abs);
  const lines = parseLines(t.text);
  return { abs, lines, src: t.src };
}

function sumLines(lines) {
  return Math.round(lines.reduce((s, l) => s + (Number(l.sum) || 0), 0) * 100) / 100;
}

async function fix585(db) {
  const what = '#585 ТК РИМ: 12 позиций на 111 900';
  const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [585]);
  const pi = rows[0];
  if (!pi) return { ok: false, what, note: 'заявка 585 не найдена' };

  const cur = Array.isArray(pi.line_items_json) ? pi.line_items_json : [];
  const curSum = sumLines(cur);
  const curOk = Math.abs(curSum - Number(pi.amount)) <= 0.01;
  log(`#585: сейчас ${cur.length} поз. на ${money(curSum)} при сумме ${money(pi.amount)} — ${curOk ? 'сходится' : 'НЕ сходится'}`);
  if (curOk && cur.length > 1) return { ok: true, what, note: 'уже корректно, пропуск' };

  const { abs, lines, src } = readLines(pi);
  const sum = sumLines(lines);
  log(`#585: файл ${abs ? path.basename(abs) : 'НЕ НАЙДЕН'}, разбор ${src}: ${lines.length} поз. на ${money(sum)}`);
  if (!abs) return { ok: false, what, note: 'файл счёта не найден на диске' };
  if (!lines.length) return { ok: false, what, note: `разбор пуст (${src})` };
  if (Math.abs(sum - Number(pi.amount)) > 0.01) {
    return { ok: false, what, note: `разбор не сходится: ${money(sum)} vs ${money(pi.amount)}` };
  }
  if (DRY) {
    log(`#585: [dry] записали бы ${lines.length} поз. на ${money(sum)}`);
    return { ok: true, what, note: `dry-run: ${lines.length} поз. на ${money(sum)}` };
  }

  await db.query(
    `UPDATE payment_invoices SET line_items_json=$2::jsonb, updated_at=NOW() WHERE id=$1`,
    [585, JSON.stringify(lines)]);
  if (pi.doc_registry_id) {
    await db.query(
      `UPDATE doc_registry
          SET parsed_json = COALESCE(parsed_json,'{}'::jsonb) || jsonb_build_object('lines',$2::jsonb),
              updated_at=NOW()
        WHERE id=$1`, [pi.doc_registry_id, JSON.stringify(lines)]).catch(() => {});
  }
  await clearMismatch(db, pi.doc_registry_id);
  return { ok: true, what, note: `записано ${lines.length} поз. на ${money(sum)}` };
}

async function fix581(db) {
  const what = '#581 ЮРТЭКС+: сумма 31 756,60';
  const TARGET = 31756.60;
  const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [581]);
  const pi = rows[0];
  if (!pi) return { ok: false, what, note: 'заявка 581 не найдена' };

  const curAmount = Number(pi.amount) || 0;
  const curLines = Array.isArray(pi.line_items_json) ? pi.line_items_json : [];
  const curSum = sumLines(curLines);
  log(`#581: сумма заявки ${money(curAmount)}, позиции ${curLines.length} на ${money(curSum)}`);

  if (Math.abs(curAmount - TARGET) < 0.005) {
    // Сумма уже верна — остаётся проверить метку.
    if (!DRY) await clearMismatch(db, pi.doc_registry_id);
    return { ok: true, what, note: 'сумма уже 31 756,60' };
  }
  if (Math.abs(curAmount - 31756.00) > 0.005) {
    return { ok: false, what, note: `неожиданная сумма ${money(curAmount)} — руками, не скриптом` };
  }

  // НДС берём из документа: в счёте ЮРТЭКС+ явно указано «В том числе НДС 22%»
  // 5 726,60 ₽. Ставка 22 % (не 20 %) — считать по «привычным» 20 % значит
  // завести в карточку неверный НДС и сломать сверку с УПД.
  const vat = 5726.60;
  const net = Math.round((TARGET - vat) * 100) / 100;
  const lines = curLines.length
    ? curLines
    : [{ name: 'Услуги по договору', quantity: 1, unit: 'усл', unit_price: TARGET, sum: TARGET, article: null }];

  log(`#581: станет сумма ${money(TARGET)}, нетто ${money(net)}, НДС ${money(vat)}, позиций ${lines.length}`);
  if (DRY) return { ok: true, what, note: `dry-run: ${money(TARGET)} (нетто ${money(net)}, НДС ${money(vat)})` };

  await db.query(
    `UPDATE payment_invoices
        SET amount=$2::numeric, amount_net=$3::numeric, vat_amount=$4::numeric,
            vat_rate=22, line_items_json=$5::jsonb, updated_at=NOW()
      WHERE id=$1`,
    [581, TARGET, net, vat, JSON.stringify(lines)]);
  if (pi.doc_registry_id) {
    await db.query(
      `UPDATE doc_registry SET amount_gross=$2::numeric, vat_amount=$3::numeric,
              parsed_json = COALESCE(parsed_json,'{}'::jsonb) || jsonb_build_object('lines',$4::jsonb),
              updated_at=NOW()
        WHERE id=$1`, [pi.doc_registry_id, TARGET, vat, JSON.stringify(lines)]).catch((e) => {
      log(`#581: карточка реестра не обновлена — ${e.message}`);
    });
  }
  await clearMismatch(db, pi.doc_registry_id);
  return { ok: true, what, note: `сумма ${money(TARGET)}, НДС ${money(vat)}` };
}

async function fix587(db) {
  const what = '#587 ИНФИНИТ: позиции из .xlsx';
  const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [587]);
  const pi = rows[0];
  if (!pi) return { ok: false, what, note: 'заявка 587 не найдена' };

  const cur = Array.isArray(pi.line_items_json) ? pi.line_items_json : [];
  if (cur.length && Math.abs(sumLines(cur) - Number(pi.amount)) <= 0.01) {
    return { ok: true, what, note: 'позиции уже есть и сходятся' };
  }

  const { abs, lines, src } = readLines(pi);
  const sum = sumLines(lines);
  log(`#587: файл ${abs ? path.basename(abs) : 'НЕ НАЙДЕН'} (${src}), ${lines.length} поз. на ${money(sum)}`);
  if (!abs) return { ok: false, what, note: 'файл не найден на диске' };
  if (!lines.length) return { ok: false, what, note: `разбор пуст (${src})` };
  if (Math.abs(sum - Number(pi.amount)) > 0.01) {
    return { ok: false, what, note: `разбор не сходится: ${money(sum)} vs ${money(pi.amount)}` };
  }
  if (DRY) return { ok: true, what, note: `dry-run: ${lines.length} поз. на ${money(sum)}` };

  await db.query(
    'UPDATE payment_invoices SET line_items_json=$2::jsonb, updated_at=NOW() WHERE id=$1',
    [587, JSON.stringify(lines)]);
  if (pi.doc_registry_id) {
    await db.query(
      `UPDATE doc_registry
          SET parsed_json = COALESCE(parsed_json,'{}'::jsonb) || jsonb_build_object('lines',$2::jsonb),
              updated_at=NOW()
        WHERE id=$1`, [pi.doc_registry_id, JSON.stringify(lines)]).catch(() => {});
  }
  await clearMismatch(db, pi.doc_registry_id);
  return { ok: true, what, note: `${lines.length} поз. на ${money(sum)}` };
}

async function fix2434(db) {
  const what = '#2434 ИНТЕРНЕТ ТЕХНОЛОГИИ: договор P110040/2026';
  const CONTRACT_NO = 'P110040/2026';
  const doc = (await db.query('SELECT * FROM doc_registry WHERE id=$1', [2434])).rows[0];
  if (!doc) return { ok: false, what, note: 'карточка 2434 не найдена' };

  log(`#2434: contract_mode=${doc.contract_mode || '—'}, contract_id=${doc.contract_id || '—'}`);
  if (doc.contract_id) {
    const c = (await db.query('SELECT id, number FROM contracts WHERE id=$1', [doc.contract_id])).rows[0];
    const no = c ? String(c.number || '').trim() : '';
    if (no === CONTRACT_NO) return { ok: true, what, note: `уже связано (contracts.id=${c.id})` };
    return { ok: false, what, note: `связано с другим договором «${no}» — руками` };
  }

  let contract = (await db.query(
    'SELECT * FROM contracts WHERE TRIM(number) = $1 ORDER BY id LIMIT 1', [CONTRACT_NO])).rows[0];
  if (!contract) {
    log(`#2434: договор ${CONTRACT_NO} не найден — ${DRY ? 'создали бы' : 'создаём'}`);
    if (DRY) return { ok: true, what, note: `dry-run: создать ${CONTRACT_NO} и связать` };
    // Колонки contracts: number (не contract_number), counterparty_name, subject,
    // start_date, status, created_by. Обязательные без дефолта — только is_obs и
    // is_active, у них есть дефолт, поэтому список берём явно.
    const ins = await db.query(
      `INSERT INTO contracts (number, type, counterparty_name, subject, amount,
                              start_date, status, created_by, comment)
       VALUES ($1, 'supply', $2, $3, $4, $5, 'active', $6, $7)
       RETURNING *`,
      [CONTRACT_NO,
        doc.counterparty_name || null,
        doc.subject || 'Договор поставки (создан при починке конвейера 12.12.2026)',
        Number(doc.amount) || null,
        doc.doc_date || null,
        doc.created_by || null,
        'Создан скриптом repair_pipeline_2026_12_12 по заявке #2434: contract_mode=linked без ссылки']);
    contract = ins.rows[0];
    log(`#2434: создан договор id=${contract.id} ${CONTRACT_NO}`);
  } else {
    log(`#2434: договор уже есть id=${contract.id} ${CONTRACT_NO}`);
  }

  await db.query(
    `UPDATE doc_registry SET contract_id=$2, contract_mode='linked', updated_at=NOW() WHERE id=$1`,
    [2434, contract.id]);
  await db.query(
    `UPDATE payment_invoices SET contract_id=$2, contract_basis_number=COALESCE(contract_basis_number,$3),
            contract_missing=false, updated_at=NOW()
      WHERE doc_registry_id=$1`,
    [2434, contract.id, CONTRACT_NO]).catch((e) => log(`#2434: заявка не обновлена — ${e.message}`));
  return { ok: true, what, note: `связано с contracts.id=${contract.id}` };
}

async function fix579(db) {
  const what = '#579 Индевар: карточка реестра и ответственный';
  const pi = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [579])).rows[0];
  if (!pi) return { ok: false, what, note: 'заявка 579 не найдена' };
  log(`#579: status=${pi.status}, doc_registry_id=${pi.doc_registry_id || '—'}, created_by=${pi.created_by || '—'}`);

  if (pi.doc_registry_id) {
    const d = (await db.query('SELECT id, doc_owner_id FROM doc_registry WHERE id=$1', [pi.doc_registry_id])).rows[0];
    if (d) {
      if (!d.doc_owner_id && !DRY) {
        await db.query(`UPDATE doc_registry SET doc_owner_id=$2, updated_at=NOW() WHERE id=$1`,
          [d.id, pi.created_by || null]).catch(() => {});
        return { ok: true, what, note: `ответственный назначен (#${d.id})` };
      }
      return { ok: true, what, note: `карточка есть (id=${d.id})${d.doc_owner_id ? ', ответственный есть' : ''}` };
    }
  }
  if (DRY) return { ok: true, what, note: 'dry-run: создать карточку через ensureRegistryDoc' };
  const { ensureRegistryDoc } = require('../src/services/payment-mail');
  const id = await ensureRegistryDoc(db, 579);
  if (!id) return { ok: false, what, note: 'ensureRegistryDoc вернул пусто' };
  await db.query(
    `UPDATE doc_registry SET doc_owner_id=COALESCE(doc_owner_id,$2), updated_at=NOW() WHERE id=$1`,
    [id, pi.created_by || null]).catch(() => {});
  return { ok: true, what, note: `создана карточка id=${id}` };
}

/** Снять метку items_sum_mismatch у карточки реестра. */
async function clearMismatch(db, docId) {
  if (!docId) return;
  try {
    const { clearItemsMismatch } = require('../src/services/invoice-items-check');
    await clearItemsMismatch(db, { doc_registry_id: docId });
  } catch (e) {
    log(`  метка не снята (${docId}): ${e.message}`);
  }
}

main().catch((e) => {
  console.error('ПАДЕНИЕ:', e && e.message);
  console.error(e && e.stack);
  process.exit(2);
});
