'use strict';

/**
 * invoice-lines-fill.js — восстановить позиции (номенклатуру) счёта.
 *
 * ── Зачем (15.12.2026, конвейер счетов) ─────────────────────────────────────
 * Счета, заведённые вручную через Doc Hub (POST /doc-registry → upload PDF →
 * quick_pay), приходили в payment_invoices с `line_items_json = []`, хотя в
 * PDF позиции есть. Конвейер (tools/pipeline_check.js, чек 8) справедливо
 * ругался «карточки неполные — позиций 0, файл да».
 *
 * Причина была в порядке разбора:
 *   • `maybeScheduleParse` умеет разбирать позиции только из .xlsx/.txt/.json;
 *     для PDF он сразу ставит `catalog_parse_pending` и `parsed_json = []`;
 *   • почтовый intake позиции после OCR добирает через ИИ
 *     (`doc-email-intake.js:1860-1886`), а ручная загрузка — нет;
 *   • регекс-парсер `extractInvoiceLines` на табличных PDF поставщиков даёт 0
 *     строк (на проверке 612/597/613/598/614/600 — 0 из 6).
 *
 * Что здесь: одна точка правды «добрать позиции после текст-слоя/OCR».
 * Порядок источников:
 *   1. `extractInvoiceLines` (регулярки, бесплатно);
 *   2. ИИ `extractByAI` (понимает таблицу, на этих PDF дал 6/6);
 *   3. запись только при сходке с итогом (`checkItemsVsAmount`) — тот же гейт,
 *      что в `backfill-lines.js`; частичный разбор не пишем.
 * Сумму счёта, НДС и прочие поля НЕ трогаем — только позиции.
 */

const { extractInvoiceLines } = require('./invoice-extract');
const { checkItemsVsAmount } = require('./invoice-items-check');

const num = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

/** Привести строку позиции к общему виду (как в invoice-ai-extract / backfill). */
function normalizeLine(l) {
  if (!l || typeof l !== 'object') return { name: '', quantity: null, unit: null, unit_price: null, sum: null };
  const name = String(l.name || l.title || l.description || '').trim().slice(0, 300);
  const quantity = num(l.quantity != null ? l.quantity : l.qty);
  const unitPrice = num(l.unit_price != null ? l.unit_price : l.price);
  let sum = num(l.sum != null ? l.sum : (l.total != null ? l.total : l.amount));
  if (sum == null && quantity && unitPrice) sum = Math.round(quantity * unitPrice * 100) / 100;
  return {
    name,
    article: l.article || null,
    quantity,
    unit: l.unit || null,
    unit_price: unitPrice,
    sum,
  };
}

/**
 * Разобрать текст счёта в позиции: регулярки, затем ИИ.
 * @param {string} text — уже извлечённый текст (text layer / OCR / vision)
 * @param {{db?:object}} [opts]
 * @returns {Promise<{lines:Array, source:string}>}
 */
async function linesFromText(text, opts = {}) {
  const src = String(text || '');
  if (!src.trim()) return { lines: [], source: '' };

  let lines = [];
  try {
    lines = extractInvoiceLines(src) || [];
  } catch (_) { lines = []; }
  if (lines.length) return { lines: lines.map(normalizeLine), source: 'regex' };

  try {
    const aiEx = require('./invoice-ai-extract');
    const ai = await aiEx.extractByAI(src, opts);
    const cand = ai && ai.ok && ai.data && Array.isArray(ai.data.lines) ? ai.data.lines : [];
    if (cand.length) return { lines: cand.map(normalizeLine), source: 'ai' };
  } catch (_) { /* ИИ недоступен — остаёмся с пустым списком */ }

  return { lines: [], source: '' };
}

/**
 * Прочитать файл (PDF/скан/Office) и разобрать из него позиции.
 * @param {string} absPath
 * @param {string} [fileName]
 * @param {{db?:object}} [opts]
 * @returns {Promise<{lines:Array, source:string, text?:string, reason?:string}>}
 */
async function linesFromFile(absPath, fileName, opts = {}) {
  let text = '';
  try {
    const docText = require('./invoice-doc-text');
    const got = await docText.extractInvoiceFileText(absPath, fileName);
    if (!got || !got.ok) return { lines: [], source: '', reason: (got && got.reason) || 'no_text' };
    text = got.text || '';
  } catch (e) {
    return { lines: [], source: '', reason: 'extract_error: ' + e.message };
  }
  const r = await linesFromText(text, opts);
  return { ...r, text };
}

/**
 * Записать позиции в заявку (и в parsed_json реестра, если ссылка есть).
 * Гейт: позиции должны сходиться с итогом (gross или net в пределах копейки),
 * иначе НЕ пишем — оставляем человеку сигнал. Пустой список не считается гейтом,
 * сюда его и так не пускают.
 * @returns {Promise<{ok:boolean, written?:boolean, reason?:string, items_sum?:number}>}
 */
async function saveLines(db, pay, rawLines) {
  if (!db || !pay) return { ok: false, reason: 'no_pay' };
  const clean = (Array.isArray(rawLines) ? rawLines : []).map(normalizeLine).filter((l) => l.name && l.sum != null);
  if (!clean.length) return { ok: false, reason: 'empty' };

  let gate = checkItemsVsAmount({
    line_items_json: clean,
    amount: pay.amount,
    vat_amount: Number(pay.vat_amount) || 0,
  });
  if (!gate.ok) {
    /* 15.12.2026 (#598, Техноавиа): ИИ вернул одну позицию 26 × 30 409,84 =
       790 655,84, а «Сумма без НДС» в счёте 790 655,74 — цена за единицу
       округлена до копейки, хвост 0,10 ₽. Это не потерянная строка:
       подтягиваем последнюю позицию к итогу счёта, но только в пределах 1 ₽. */
    const gross = Number(pay.amount) || 0;
    const net = pay.vat_amount != null ? gross - Number(pay.vat_amount) : null;
    const near = [gross, net].filter((t) => t > 0).find((t) => Math.abs(gate.items_sum - t) <= 1);
    if (near != null && clean.length) {
      const diff = Math.round((near - gate.items_sum) * 100) / 100;
      const last = clean[clean.length - 1];
      last.sum = Math.round((Number(last.sum) + diff) * 100) / 100;
      gate = checkItemsVsAmount({
        line_items_json: clean,
        amount: pay.amount,
        vat_amount: Number(pay.vat_amount) || 0,
      });
    }
  }
  if (!gate.ok) {
    return { ok: false, reason: 'mismatch', items_sum: gate.items_sum };
  }

  try {
    const upd = await db.query(
      `UPDATE payment_invoices SET line_items_json=$2::jsonb, updated_at=NOW(),
              vat_amount=COALESCE(vat_amount,$3::numeric),
              vat_rate=COALESCE(vat_rate,$4::numeric),
              amount_net=COALESCE(amount_net,$5::numeric)
        WHERE id=$1
          AND COALESCE(payment_status,'') NOT IN
              ('paid','cash_issued','cash_received','expense_reported')
          AND COALESCE(status,'') <> 'paid'
          AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
          AND payment_doc_id IS NULL
        RETURNING id`,
      [pay.id, JSON.stringify(clean),
        pay.vat_amount != null ? Number(pay.vat_amount) : null,
        pay.vat_rate != null ? Number(pay.vat_rate) : null,
        pay.amount_net != null ? Number(pay.amount_net) : null]);
    if (!upd.rowCount) return { ok: false, reason: 'paid_forbidden' };

    if (pay.doc_registry_id) {
      await db.query(
        `UPDATE doc_registry
            SET parsed_json=$2::jsonb,
                incomplete_reasons=array_remove(COALESCE(incomplete_reasons,'{}'::text[]), 'catalog_parse_pending'),
                is_incomplete = EXISTS (
                  SELECT 1 FROM unnest(array_remove(COALESCE(incomplete_reasons,'{}'::text[]), 'catalog_parse_pending')) AS x
                   WHERE x <> 'catalog_parse_pending'
                ),
                updated_at=NOW()
          WHERE id=$1`,
        [pay.doc_registry_id, JSON.stringify(clean)]).catch(() => {});
    }
    try {
      const { clearItemsMismatch } = require('./invoice-items-check');
      await clearItemsMismatch(db, { doc_registry_id: pay.doc_registry_id });
    } catch (_) { /* метка не блокирует запись позиций */ }
    return { ok: true, written: true, items_sum: gate.items_sum };
  } catch (e) {
    return { ok: false, reason: 'write: ' + e.message };
  }
}

/**
 * Полный цикл для одного счёта: файл → текст → позиции → (гейт) → запись.
 * Безопасно вызывать в фоне: все ошибки ловятся и возвращаются в объекте.
 */
async function fillInvoiceLines(db, payId, opts = {}) {
  try {
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [payId]);
    const pay = rows[0];
    if (!pay) return { ok: false, reason: 'not_found' };
    const cur = Array.isArray(pay.line_items_json) ? pay.line_items_json : [];
    if (cur.length) return { ok: true, skipped: 'has_lines', lines: cur.length };
    if (!pay.file_path) return { ok: false, reason: 'no_file' };

    /* 15.12.2026: у заявок, созданных через quick_pay до этой правки, НДС
       остался только в карточке реестра (`doc_registry`), а в заявке
       `vat_amount/vat_rate/amount_net` = NULL. Без НДС гейт считает нетто
       равным gross, а ИИ разбирает таблицу БЕЗ НДС — сумма позиций
       с итогом не сходится на величину НДС (у #598 это 173 944 ₽).
       Поэтому перед сверкой подтягиваем НДС из карточки, если он пуст. */
    if (pay.vat_amount == null && pay.doc_registry_id) {
      const d = (await db.query(
        'SELECT vat_amount, vat_rate, amount_net FROM doc_registry WHERE id=$1',
        [pay.doc_registry_id])).rows[0];
      if (d) {
        pay.vat_amount = d.vat_amount;
        pay.vat_rate = d.vat_rate;
        pay.amount_net = d.amount_net;
      }
    }

    const fs = require('fs');
    const path = require('path');
    const rawPath = String(pay.file_path || '');
    const rel = rawPath.replace(/^\/?uploads\//i, '').replace(/^[\\/]+/, '');
    const baseUploads = path.resolve(process.env.UPLOAD_DIR || process.env.UPLOADS_DIR || path.join(process.cwd(), 'uploads'));
    const candidates = [
      rawPath,
      path.join(process.cwd(), rawPath.replace(/^\/+/, '')),
      path.join(baseUploads, rel),
      path.join(process.cwd(), 'public', rawPath.replace(/^\/+/, '')),
    ];
    const full = candidates.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
    if (!full) return { ok: false, reason: 'file_missing' };

    const got = await linesFromFile(full, pay.file_name || path.basename(full), opts);
    if (!got.lines.length) return { ok: false, reason: got.reason || 'no_lines' };
    const saved = await saveLines(db, pay, got.lines);
    return { ...saved, source: got.source, lines: got.lines.length };
  } catch (e) {
    return { ok: false, reason: 'error: ' + (e && e.message) };
  }
}

module.exports = { linesFromText, linesFromFile, saveLines, fillInvoiceLines };
