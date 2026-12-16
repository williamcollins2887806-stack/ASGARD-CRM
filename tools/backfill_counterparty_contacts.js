#!/usr/bin/env node
'use strict';

/**
 * tools/backfill_counterparty_contacts.js
 *
 * V499: достать почту, телефон и контактное лицо из уже пришедших счетов.
 *
 * ЗАДАЧА (заказчик 17.11.2026): «перед отправкой мы в модалке должны видеть,
 * если нет емейла, и иметь возможность его добавить или изменить».
 *
 * ПОЧЕМУ НЕ ИЗ `parsed_json`. Проверено на проде 17.11.2026: `parsed_json` у
 * 1707 счетов — это пустые массивы `[]`, текста OCR там нет (документы пришли
 * импортом Excel). Единственный реальный источник — PDF-файлы в
 * `doc_registry.original_path_url` (114 штук с файлом, из них счетов ~100).
 *
 * ДВА РЕЖИМА:
 *   1. по умолчанию — только текстовый слой PDF (`pdf-parse`), без OCR.
 *      Быстро, десятки документов за секунды. Сканы без слоя пропускаются.
 *   2. `--ocr` — с OCR через `pdf-ocr.ocrPdfPath` (дорого, минуты на документ,
 *      нужен API-ключ vision). Включать осознанно.
 *
 * Запуск:
 *   node tools/backfill_counterparty_contacts.js                 # отчёт
 *   node tools/backfill_counterparty_contacts.js --apply          # записать
 *   node tools/backfill_counterparty_contacts.js --apply --ocr    # + OCR сканов
 *   node tools/backfill_counterparty_contacts.js --limit=50
 *
 * Отчёт: tests/reports/COUNTERPARTY-CONTACTS.json
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
  const { pool } = require('../src/services/db');const { extractContacts } = require('../src/services/counterparty-contacts');
const { storeContacts } = require('../src/services/contacts-store');

const APPLY = process.argv.includes('--apply');
const USE_OCR = process.argv.includes('--ocr');
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const LIMIT = limitArg ? Number(limitArg.split('=')[1]) : 200;
const REPORT = path.join(__dirname, '..', 'tests', 'reports', 'COUNTERPARTY-CONTACTS.json');
const ROOT = path.join(__dirname, '..');

function absPath(rel) {
  const p = String(rel || '').trim();
  if (!p) return null;
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
}

/**
 * Текст документа.
 *
 * НЕ вызываем `pdf-parse` здесь напрямую: он при загрузке патчит `fs.readFile`
 * (так он работает), и после этого наш собственный `fs.readFile(buf)` падает с
 * «cb argument must be of type function». Поэтому весь разбор идёт через
 * `ocrPdfPath`, который уже умеет и текстовый слой, и vision-OCR, и не ломает fs.
 *
 * @returns {Promise<{text:string, source:'text_layer'|'ocr'|'none'}>}
 */
async function documentText(file, opts) {
  const o = opts || {};
  try {
    const { ocrPdfPath, _tryTextLayer } = require('../src/services/pdf-ocr');
    // Без --ocr сканы не трогаем: vision-OCR идёт минутами на документ и
    // требует внешнего ключа. Пробуем только текстовый слой.
    if (o.textOnly) {
      const layer = await _tryTextLayer(file).catch(() => null);
      const text = String((layer && layer.text) || '').trim();
      return { text, source: text ? 'text_layer' : 'none' };
    }
    const res = await ocrPdfPath(file, path.basename(file), {
      dpi: o.dpi || 150,
      textLayer: true,
    });
    const text = String((res && res.text) || '').trim();
    const src = res && res.diagnostics && res.diagnostics.source === 'text_layer'
      ? 'text_layer' : (text ? 'ocr' : 'none');
    return { text, source: src };
  } catch (e) {
    return { text: '', source: 'none', error: e && e.message };
  }
}

async function main() {
  const db = pool;

  const report = {
    generated_at: new Date().toISOString(),
    applied: APPLY,
    ocr: USE_OCR,
    scanned: 0,
    file_missing: 0,
    has_text_layer: 0,
    ocr_used: 0,
    registry_gap: [],
    registry_gap_checked: 0,
    registry_gap_filled: 0,
    found_email: 0,
    found_phone: 0,
    found_person: 0,
    written_email: 0,
    written_phone: 0,
    samples: [],
    failures: [],
  };

  // ── ШАГ 1 (основной): реестр → справочник ───────────────────────────────
  //
  // Самый надёжный источник — не OCR, а уже заполненные поля строк реестра.
  // На проде 17.11.2026: 1103 документа с почтой (легаси-импорт Excel), но
  // 15 карточек поставщиков без неё и 20 без телефона. Переносим — это ровно
  // те адреса, которыми уже пользовались в переписке.
  const gap = await db.query(
    `SELECT d.supplier_id, d.counterparty_name,
            string_agg(DISTINCT NULLIF(d.counterparty_email,''), ';') AS emails,
            string_agg(DISTINCT NULLIF(d.counterparty_phone,''), ';') AS phones,
            count(*)::int AS docs
       FROM doc_registry d
       JOIN suppliers s ON s.id = d.supplier_id
      WHERE d.deleted_at IS NULL
        AND (COALESCE(d.counterparty_email,'') <> '' OR COALESCE(d.counterparty_phone,'') <> '')
        AND (COALESCE(s.email,'') = '' OR COALESCE(s.phone,'') = '')
      GROUP BY d.supplier_id, d.counterparty_name
      ORDER BY count(*) DESC`);
  report.registry_gap_checked = gap.rows.length;

  for (const g of gap.rows) {
    const emails = String(g.emails || '').split(';').map((x) => x.trim()).filter(Boolean);
    const phones = String(g.phones || '').split(';').map((x) => x.trim()).filter(Boolean);
    const item = {
      supplier_id: g.supplier_id,
      counterparty: g.counterparty_name,
      docs: g.docs,
      emails,
      phones,
      applied: false,
    };
    if (APPLY) {
      try {
        const res = await storeContacts(db, g.supplier_id, {
          emails, phones, email: emails[0] || null, phone: phones[0] || null,
        }, { source: 'excel' });
        item.applied = !!(res.written.email || res.written.phone);
        if (item.applied) report.registry_gap_filled++;
      } catch (e) {
        report.failures.push({ supplier_id: g.supplier_id, error: String(e && e.message) });
      }
    }
    report.registry_gap.push(item);
    console.log(`карточка #${g.supplier_id} (${g.counterparty_name}, ${g.docs} док.): `
      + `${emails[0] || '—'} / ${phones[0] || '—'}`);
  }

  // ── ШАГ 2: из файлов счетов (текстовый слой, без OCR) ────────────────────
  const { rows } = await db.query(
    `SELECT d.id, d.supplier_id, d.counterparty_name, d.counterparty_inn,
            d.invoice_number, d.original_path_url,
            COALESCE(s.email,'') AS s_email, COALESCE(s.phone,'') AS s_phone
       FROM doc_registry d
       LEFT JOIN suppliers s ON s.id = d.supplier_id
      WHERE d.deleted_at IS NULL
        AND d.package_type = 'invoice'
        AND COALESCE(d.original_path_url,'') <> ''
        AND COALESCE(d.counterparty_email,'') = ''
        AND (s.id IS NULL OR (COALESCE(s.email,'') = '' AND COALESCE(s.phone,'') = ''))
      ORDER BY d.id DESC
      LIMIT $1`, [LIMIT]);
  report.scanned = rows.length;

  for (const r of rows) {
    const file = absPath(r.original_path_url);
    if (!file || !fs.existsSync(file)) { report.file_missing++; continue; }

    let text = '';
    let src = 'none';
    try {
      const got = await documentText(file, { dpi: 150, textOnly: !USE_OCR });
      text = got.text;
      src = got.source;
      if (src === 'text_layer') report.has_text_layer++;
      else if (src === 'ocr') report.ocr_used++;
    } catch (_) { /* не критично */ }

    if (!text || text.length < 40) continue;

    let c;
    try {
      c = extractContacts(text);
    } catch (e) {
      report.failures.push({ doc_id: r.id, error: String(e && e.message) });
      continue;
    }
    if (c.email) report.found_email++;
    if (c.phone) report.found_phone++;
    if (c.contact_person) report.found_person++;
    if (!c.email && !c.phone && !c.contact_person) continue;

    if (report.samples.length < 40) {
      report.samples.push({
        doc_id: r.id,
        counterparty: r.counterparty_name,
        supplier_id: r.supplier_id,
        email: c.email,
        phone: c.phone,
        person: c.contact_person,
        warnings: c.warnings,
      });
    }

    if (APPLY) {
      // Строка реестра — всегда (она и есть источник для модалки).
      try {
        await db.query(
          `UPDATE doc_registry
              SET counterparty_email = COALESCE(NULLIF(counterparty_email,''), $2),
                  counterparty_phone = COALESCE(NULLIF(counterparty_phone,''), $3),
                  updated_at = NOW()
            WHERE id=$1`,
          [r.id, c.email, c.phone]);
        if (c.email) report.written_email++;
        if (c.phone) report.written_phone++;
      } catch (e) {
        report.failures.push({ doc_id: r.id, error: 'doc: ' + (e && e.message) });
      }
      // Карточка — если она есть и поле пустое.
      if (r.supplier_id) {
        try {
          await storeContacts(db, r.supplier_id, {
            emails: c.emails, phones: c.phones,
            email: c.email, phone: c.phone, contact_person: c.contact_person,
          }, { source: 'invoice' });
        } catch (e) {
          report.failures.push({ doc_id: r.id, error: 'sup: ' + (e && e.message) });
        }
      }
    }
  }

  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8');

  console.log(`\n[реестр → справочник] расхождений: ${report.registry_gap_checked}`
    + (APPLY ? `, дозаполнено: ${report.registry_gap_filled}` : ''));
  console.log(`[файлы счетов] счетов с файлом: ${report.scanned}`);
  console.log(`файла нет на диске: ${report.file_missing}`);
  console.log(`текстовый слой: ${report.has_text_layer}, через OCR: ${report.ocr_used}`);
  console.log(`найдено почты: ${report.found_email}, телефонов: ${report.found_phone}, лиц: ${report.found_person}`);
  if (APPLY) console.log(`записано в строки: почта ${report.written_email}, телефон ${report.written_phone}`);
  else console.log('режим отчёта. Для записи: --apply');
  console.log(`отчёт: ${REPORT}`);

  await db.end();
}

main().catch((e) => {
  console.error('ОШИБКА: ' + (e && e.stack || e));
  process.exit(1);
});
