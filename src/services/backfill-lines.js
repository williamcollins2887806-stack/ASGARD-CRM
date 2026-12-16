'use strict';

/**
 * src/services/backfill-lines.js
 *
 * D-380: автоматическое дозаполнение номенклатуры счетов.
 *
 * ЗАЧЕМ. Счёт может создаться без позиций (`line_items_json = []`), даже если
 * всё остальное распозналось. Причины:
 *   • кончились деньги на ИИ-API (реальный случай 24–27.10.2026);
 *   • провайдер вернул ошибку, письмо попало в инфраструктурный сбой;
 *   • скан без текстового слоя, OCR вернул только итог;
 *   • счёт загружен файлом, а не пришёл письмом.
 *
 * Последствие функциональное: заявка есть, сумма верна, платить можно —
 * но бухгалтерии нечего сопоставить с УПД, в реестре не видно, за что платим.
 *
 * ЧТО ДЕЛАЕТ. Идёт по счетам БЕЗ позиций и восстанавливает их из документа:
 *   1. текстовый слой PDF через `pdftotext` — бесплатно и точно;
 *   2. если слоя нет — локальный OCR через `tesseract` — тоже бесплатно;
 *   3. платный ИИ — только при явном флаге `useAi`.
 *
 * Суммы НЕ подгоняются под итог: если сумма строк расходится с суммой счёта,
 * это сигнал, а не повод переписать цифры.
 *
 * ВЫЗОВ. Автоматически из `imap.js` при старте сервиса и раз в сутки —
 * поэтому после пополнения баланса ИИ достаточно перезапуска, ручная работа
 * не нужна. Плюс руками: `node tools/backfill_invoice_lines.js`.
 */

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { checkItemsVsAmount } = require('./invoice-items-check');

const num = (v) => {
  if (v == null) return null;
  const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};

// Строки, которые не являются позициями.
const SKIP_LINE = /^(итого|всего|в том числе|ндс|сумма|наименование|№|поставщик|покупатель|руководитель|бухгалтер|менеджер)/i;
// Колонтитулы, реквизиты, даты — в позиции не попадают.
const JUNK_LINE = /(\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2}|gmt|инн|кпп|бик|р\/с|к\/с|тел\.|www\.|@|e-?mail|страниц|лист)/i;

/**
 * Разобрать позиции из текста счёта.
 *
 * Консервативно: лучше вернуть меньше строк, чем выдумать лишнюю. Позиция
 * должна иметь порядковый номер, осмысленное наименование (букв больше
 * половины) и денежную сумму.
 *
 * @param {string} text
 * @returns {Array<{name:string,quantity:number|null,unit:string|null,sum:number,article:null,unit_price:number|null}>}
 */
function parseLines(text) {
  if (!text) return [];
  const out = [];

  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.length < 12) continue;
    if (SKIP_LINE.test(line)) continue;
    if (JUNK_LINE.test(line)) continue;

    const m = line.match(/^(\d{1,3})[.)\s]+(.+)$/);
    if (!m) continue;
    const rest = m[2];

    const nums = [...rest.matchAll(/(\d[\d\s]*[.,]\d{2})/g)].map((x) => x[1]);
    if (!nums.length) continue;

    const nameEnd = rest.search(/\s{2,}\d|\s\d+[\.,]\d{2}/);
    const name = (nameEnd > 0 ? rest.slice(0, nameEnd) : rest).replace(/\s{2,}/g, ' ').trim();
    if (name.length < 5) continue;

    const words = name.split(/\s+/).filter((w) => w.length > 1);
    if (words.length < 1) continue;

    // Наименование не должно состоять из цифр и дефисов («-- -- --»).
    //
    // До 12.12.2026 здесь стояло `letters < name.length * 0.5` — жёсткая доля
    // букв. На счетах с артикулами и размерами («6234 (фуфайка,кальсоны),
    // 10,6 кал/кв.см р.48-50/170-176» = 42 % букв) ВСЕ позиции отбрасывались,
    // оставалась одна «чистая», и бэкфилл писал в заявку 1 строку из 12
    // (#585: 18 300 вместо 111 900). Долю заменили на абсолютный минимум букв
    // и требование хотя бы одного «словесного» слова.
    const letters = (name.match(/[А-Яа-яЁёA-Za-z]/g) || []).length;
    if (letters < 8) continue;
    if (!words.some((w) => /[А-Яа-яЁёA-Za-z]{2}/.test(w))) continue;

    const sum = num(nums[nums.length - 1]);
    if (!sum || sum < 1) continue;

    const qtyM = rest.match(/(\d+[.,]?\d*)\s*(шт|т|кг|г|м3|м2|м|л|чел|пар|компл|услуг|рулон|меш)/i);
    const qty = qtyM ? num(qtyM[1]) : null;

    out.push({
      name: name.slice(0, 300),
      quantity: qty,
      unit: qtyM ? qtyM[2].toLowerCase() : null,
      sum,
      article: null,
      unit_price: qty ? Math.round((sum / qty) * 100) / 100 : null,
    });
  }

  // OCR иногда повторяет строку — убираем дубли по имени+сумме.
  const seen = new Set();
  return out.filter((x) => {
    const k = `${x.name}|${x.sum}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Текст документа: текстовый слой, при его отсутствии — локальный OCR.
 *
 * 12.12.2026: добавлено чтение Excel (.xlsx/.xls). До этого функция умела
 * только PDF: счёт ИНФИНИТ #587 пришёл книгой Excel, `pdftotext` падал,
 * tesseract тоже (не PDF) → 0 позиций в заявке при наличии файла. FAIL
 * конвейера «карточки неполные». Excel разбираем через SheetJS (он в
 * зависимостях), лист → построчный текст → тот же `parseLines`.
 */
function readDocText(absPath) {
  if (!absPath || !fs.existsSync(absPath)) return { text: '', src: 'no_file' };

  if (/\.(xlsx|xlsm|xls)$/i.test(absPath)) {
    const text = readExcelAsText(absPath);
    return { text, src: text ? 'xlsx' : 'xlsx_empty' };
  }

  let text = '';
  try {
    text = execFileSync('pdftotext', ['-layout', absPath, '-'], {
      encoding: 'utf8', maxBuffer: 20 * 1024 * 1024,
    });
  } catch (_) { text = ''; }
  if (text.trim().length >= 120) return { text, src: 'text_layer' };

  const prefix = path.join('/tmp', 'bf_' + process.pid + '_' + Date.now());
  try {
    execFileSync('pdftoppm', ['-png', '-r', '150', '-f', '1', '-l', '3', absPath, prefix]);
    const dir = path.dirname(prefix);
    const base = path.basename(prefix);
    const files = fs.readdirSync(dir).filter((f) => f.startsWith(base)).sort();

    const parts = [];
    for (const f of files) {
      try {
        parts.push(execFileSync('tesseract', [path.join(dir, f), '-', '-l', 'rus', '--psm', '6'],
          { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }));
      } catch (_) { /* страница не распозналась */ }
      try { fs.unlinkSync(path.join(dir, f)); } catch (_) { /* */ }
    }
    const ocr = parts.join('\n');
    if (ocr.trim().length > text.trim().length) return { text: ocr, src: 'tesseract' };
    return { text, src: text.trim() ? 'text_layer' : 'ocr_empty' };
  } catch (_) {
    return { text, src: text.trim() ? 'text_layer' : 'ocr_failed' };
  }
}

/**
 * Excel-счёт → построчный текст для `parseLines`.
 *
 * Строки собираем «как в PDF»: слева номер позиции, дальше наименование,
 * затем числа. `sheet_to_json` с `header:1` даёт массивы ячеек — склеиваем
 * непустые через несколько пробелов, чтобы `parseLines` увидел колонки.
 */
function readExcelAsText(absPath) {
  try {
    const XLSX = require('xlsx');
    const wb = XLSX.read(fs.readFileSync(absPath), { type: 'buffer' });
    const out = [];
    for (const name of wb.SheetNames) {
      const ws = wb.Sheets[name];
      if (!ws) continue;
      const rows = XLSX.utils.sheet_to_json(ws, {
        header: 1, raw: true, defval: null, blankrows: false,
      });
      for (const row of rows) {
        const cells = (row || [])
          .filter((v) => v !== null && v !== '')
          .map((v) => (typeof v === 'number' ? Number(v).toFixed(2) : String(v).replace(/\s+/g, ' ').trim()));
        if (cells.length) out.push(cells.join('    '));
      }
    }
    return out.join('\n');
  } catch (_) {
    return '';
  }
}

/** Абсолютный путь к файлу счёта: вложение письма либо файл заявки. */
async function resolveFilePath(db, root, pi) {
  if (pi.source_attachment_id) {
    const a = (await db.query(
      'SELECT file_path, original_filename FROM email_attachments WHERE id=$1',
      [pi.source_attachment_id])).rows[0];
    if (a && a.file_path) {
      const rel = String(a.file_path).startsWith('uploads/')
        ? a.file_path
        : 'uploads/' + String(a.file_path).replace(/^\/?uploads\//, '');
      return { abs: path.join(root, rel), name: a.original_filename };
    }
  }
  if (pi.file_path) {
    const rel = String(pi.file_path).startsWith('uploads/')
      ? pi.file_path
      : 'uploads/' + String(pi.file_path).replace(/^\/?uploads\//, '');
    return { abs: path.join(root, rel), name: pi.file_name };
  }
  return null;
}

/**
 * Дозаполнить номенклатуру у счетов без позиций.
 *
 * @param {object} db — pg pool/клиент
 * @param {object} [opts]
 * @param {number} [opts.limit=50]     — максимум счетов за прогон
 * @param {string[]} [opts.ids]        — конкретные заявки
 * @param {boolean} [opts.apply=true]  — записывать ли результат
 * @param {boolean} [opts.useAi=false] — разрешить платный ИИ как последний шаг
 * @param {string} [opts.root]         — корень проекта
 * @returns {Promise<{scanned:number, filled:number, failed:number, details:Array}>}
 */
async function backfillInvoiceLines(db, opts = {}) {
  const root = opts.root || process.cwd();
  const limit = Math.max(1, Math.min(Number(opts.limit) || 50, 500));
  const apply = opts.apply !== false;
  const useAi = !!opts.useAi;
  const ids = Array.isArray(opts.ids) && opts.ids.length ? opts.ids : null;

  const params = [];
  let where = `pi.status <> 'rejected'`;
  if (ids) {
    params.push(ids);
    where += ` AND pi.id = ANY($${params.length}::int[])`;
  }
  params.push(limit);

  // Берём не только пустые счета, но и те, что уже помечены «сумма позиций не
  // сходится»: до 12.12.2026 бэкфилл писал ЧАСТИЧНЫЙ разбор и запирал счёт
  // навсегда (повтор не шёл, т.к. фильтр был `n_lines = 0`). Теперь такие
  // счета перечитываются заново, а запись проходит только при сверке суммы.
  const rows = (await db.query(
    `SELECT pi.id, pi.invoice_number, pi.amount, pi.vat_amount,
            pi.source_attachment_id, pi.file_path, pi.file_name, pi.doc_registry_id,
            jsonb_array_length(COALESCE(pi.line_items_json,'[]'::jsonb)) AS n_lines
       FROM payment_invoices pi
       LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id
      WHERE ${where}
        AND (
          jsonb_array_length(COALESCE(pi.line_items_json,'[]'::jsonb)) = 0
          OR COALESCE(d.incomplete_reasons, '{}'::text[]) @> ARRAY['items_sum_mismatch']
        )
      ORDER BY pi.id
      LIMIT $${params.length}`, params)).rows;

  const details = [];
  let filled = 0;
  let failed = 0;

  for (const pi of rows) {
    const rec = {
      id: pi.id,
      invoice_number: pi.invoice_number,
      amount: Number(pi.amount) || 0,
      lines: 0,
      source: null,
      sum_lines: 0,
      mismatch: 0,
      ok: false,
      error: null,
    };

    // 1. Что уже извлёк intake (денег не тратит).
    let lines = [];
    try {
      const intake = (await db.query(
        `SELECT parse_raw FROM doc_email_intake
          WHERE payment_invoice_id=$1 ORDER BY id DESC LIMIT 1`, [pi.id])).rows[0];
      if (intake && intake.parse_raw) {
        const raw = intake.parse_raw;
        const cand = Array.isArray(raw) ? raw : (raw.lines || raw.items || []);
        if (Array.isArray(cand) && cand.length) {
          lines = cand.map((l) => ({
            name: String(l.name || l.title || l.description || '').slice(0, 300),
            quantity: num(l.quantity || l.qty),
            unit: l.unit || null,
            sum: num(l.sum || l.amount || l.total),
            article: l.article || null,
            unit_price: num(l.unit_price || l.price),
          })).filter((l) => l.name && l.sum);
          if (lines.length) rec.source = 'intake.parse_raw';
        }
      }
    } catch (_) { /* нет таблицы или записи — идём дальше */ }

    // 2. Текст документа: слой или локальный OCR.
    if (!lines.length) {
      try {
        const file = await resolveFilePath(db, root, pi);
        if (file && file.abs && fs.existsSync(file.abs)) {
          const { text, src } = readDocText(file.abs);
          lines = parseLines(text);
          if (lines.length) rec.source = src;
          else rec.source = src;
        } else {
          rec.source = 'no_file';
        }
      } catch (e) {
        rec.error = String(e.message).slice(0, 200);
      }
    }

    // 3. Платный ИИ — только по явному разрешению и только если пусто.
    if (!lines.length && useAi) {
      try {
        const ai = require('./invoice-ai-extract');
        const file = await resolveFilePath(db, root, pi);
        if (file && file.abs) {
          const parsed = await ai.extractFromPdf(file.abs);
          const cand = (parsed && (parsed.lines || parsed.items)) || [];
          lines = cand.map((l) => ({
            name: String(l.name || '').slice(0, 300),
            quantity: num(l.quantity),
            unit: l.unit || null,
            sum: num(l.sum),
            article: l.article || null,
            unit_price: num(l.unit_price),
          })).filter((l) => l.name && l.sum);
          if (lines.length) rec.source = 'ai';
        }
      } catch (e) {
        rec.error = 'ai: ' + String(e.message).slice(0, 160);
      }
    }

    if (!lines.length) { failed++; details.push(rec); continue; }

    rec.lines = lines.length;
    rec.sum_lines = Math.round(lines.reduce((s, l) => s + (Number(l.sum) || 0), 0) * 100) / 100;
    rec.mismatch = Math.round(Math.abs(rec.sum_lines - rec.amount) * 100) / 100;

    // ── 12.12.2026: ГЕЙТ ПЕРЕД ЗАПИСЬЮ ────────────────────────────────────
    // Раньше частичный разбор писался молча: #585 получил 1 строку из 12
    // (18 300 при счёте 111 900) и навсегда застрял в `items_sum_mismatch`.
    // Правило простое: неполный разбор — не данные, а мусор. Не сходится с
    // итогом (ни gross, ни net) — не пишем вообще, оставляем сигнал человеку.
    // Тот же предикат, что у прод-гейта: одно поведение в двух местах.
    const gate = checkItemsVsAmount({
      line_items_json: lines,
      amount: rec.amount,
      vat_amount: Number(pi.vat_amount) || 0,
    });
    if (!gate.ok && lines.length) {
      rec.error = `mismatch: ${gate.items_sum} vs ${rec.amount}`;
      failed++;
      details.push(rec);
      continue;
    }

    if (apply) {
      try {
        /* D-560n (девятый L3-аудит 13.12.2026): крон дописывал позиции счёту,
           который уже оплачен. Выборка фильтрует только `status <> 'rejected'`,
           а между выборкой и записью счёт успевают оплатить. Деньги ушли,
           позиции поменялись — «что оплатили» перестаёт быть правдой.
           Барьер по деньгам продублирован в самом UPDATE; промах = не пишем. */
        const w = await db.query(
          `UPDATE payment_invoices SET line_items_json=$2::jsonb, updated_at=NOW()
            WHERE id=$1
              AND COALESCE(payment_status,'') NOT IN
                  ('paid','cash_issued','cash_received','expense_reported')
              AND COALESCE(status,'') <> 'paid'
              AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
              AND payment_doc_id IS NULL
            RETURNING id`,
          [pi.id, JSON.stringify(lines)]);
        if (!w.rowCount) {
          rec.error = 'paid_forbidden';
          failed++;
          details.push(rec);
          continue;
        }
        if (pi.doc_registry_id) {
          // В реестре позиции живут в parsed_json.lines — туда же, чтобы
          // карточка документа показывала то же, что заявка.
          await db.query(
            `UPDATE doc_registry
                SET parsed_json = CASE WHEN jsonb_typeof(parsed_json) = 'object'
                                       THEN parsed_json || jsonb_build_object('lines',$2::jsonb)
                                       ELSE $2::jsonb END,
                    updated_at = NOW()
              WHERE id=$1`,
            [pi.doc_registry_id, JSON.stringify(lines)]).catch(() => {});
        }
        rec.ok = true;
        filled++;
        // Счёт мог быть помечен `items_sum_mismatch` старым прогоном —
        // раз позиции теперь сходятся, метку снимаем здесь же.
        try {
          const { clearItemsMismatch } = require('./invoice-items-check');
          await clearItemsMismatch(db, { doc_registry_id: pi.doc_registry_id });
        } catch (_) { /* метка не блокирует запись позиций */ }
      } catch (e) {
        rec.error = 'write: ' + String(e.message).slice(0, 160);
        failed++;
      }
    } else {
      rec.ok = true;
      filled++;
    }
    details.push(rec);
  }

  return { scanned: rows.length, filled, failed, details };
}

module.exports = { backfillInvoiceLines, parseLines, readDocText };
