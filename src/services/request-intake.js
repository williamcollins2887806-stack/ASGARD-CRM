'use strict';

/**
 * src/services/request-intake.js
 *
 * V498: заявка (перевозка / вывоз мусора / утилизация / услуга) из письма.
 *
 * ЗАЧЕМ. Заказчик 16.11.2026 (Виктор Баринов): «нужно добавить в реестр
 * счетов согласование и добавление заявок. Есть перевозка — по ней создаётся
 * заявка, где прописан маршрут, кто заказал и кто исполнитель. Или заявка на
 * услугу, вывоз мусора. Документ, где прописаны мы как заказчики и кто-то как
 * исполнитель». Такая заявка означает, что договорные отношения уже есть,
 * а счёт будет выставлен ПОСЛЕ услуги в срок из заявки.
 *
 * РЕАЛЬНЫЙ ДОКУМЕНТ (письмо 5550, 16.11.2026 08:45):
 *   ЗАЯВКА на прием отходов, 16.11.2026
 *   Заказчик: ООО «Асгард-Сервис»   Исполнитель: ООО «Утилизация Отходов»
 *   Осадок ФККО 7 29 041 11 39 5, 10 м³ × 4 500 ₽ = 45 000 ₽
 *   Адрес: Новошахтинский НПЗ, Ростовская область
 *   Контакт: Яковлев А.А. +7 985 611 00 65
 *
 * ЧТО ДЕЛАЕМ. Создаём строку `doc_registry` с `package_type='request'`:
 * контрагент-исполнитель, сумма, вид заявки, маршрут/адрес, условия оплаты,
 * срок, вложение. Платёжную заявку (`payment_invoices`) НЕ создаём: платить
 * пока нечего — счёта нет.
 *
 * Строка заявки потом связывается со счётом (`request-match.js`).
 */

const path = require('path');

/** Вид заявки по тексту. */
function detectRequestKind(text) {
  const t = String(text || '');
  // V498: порядок важен. «Заявка на приём отходов» содержит и «транспорт»
  // (условия вывоза), поэтому утилизация проверяется ПЕРВОЙ — иначе вывоз
  // мусора определялся как перевозка.
  if (/при[её]м\s+отход|утилизац|вывоз|отход|мусор|полигон|ФККО/i.test(t)) return 'waste';
  if (/перевозк|маршрут|рейс|транспортн/i.test(t)) return 'transport';
  if (/доставк/i.test(t)) return 'transport';
  return 'service';
}

/**
 * Маршрут / адрес объекта из текста заявки.
 * Ищем строку после «Адрес», «Маршрут», «откуда/куда».
 */
function extractRoute(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (/^(маршрут|адрес\s+объекта|адрес|откуда|куда|пункт\s+назначения)/i.test(l)) {
      // Значение может быть в этой же строке после двоеточия или в следующей.
      const tail = l.replace(/^[^:]*:\s*/, '').trim();
      if (tail && tail !== l) out.push(tail);
      else if (lines[i + 1] && lines[i + 1].length > 5) out.push(lines[i + 1]);
    }
  }
  const route = out.join(' · ').replace(/\s+/g, ' ').trim();
  return route.slice(0, 500) || null;
}

/** Условия оплаты: предоплата / постоплата / по факту. */
function detectTerms(text) {
  const t = String(text || '');
  if (/предоплат|аванс|предварительн\S*\s+оплат/i.test(t)) return 'prepaid';
  if (/по\s+факту|после\s+(оказания|выполнения|получения)|постоплат/i.test(t)) return 'on_completion';
  if (/отсрочк|в\s+течение\s+\d+|постоплат/i.test(t)) return 'postpaid';
  // По умолчанию для заявки: платим после услуги — счёт выставляется позже.
  return 'on_completion';
}

/** Срок оплаты / период из текста («в течение 10 дней», «до 30.11.2026»). */
function extractPeriod(text) {
  const t = String(text || '');
  const m = t.match(/(в\s+течение\s+\d+\s+(?:рабочих\s+|календарных\s+)?дн\S*)/i)
    || t.match(/(?:срок\s+оплаты|оплата)[^\n]{0,40}?(\d{2}\.\d{2}\.\d{4})/i)
    || t.match(/(?:до)\s+(\d{2}\.\d{2}\.\d{4})/i);
  return m ? String(m[1]).trim().slice(0, 200) : null;
}

/** Название заявки для строки реестра (номер или краткий предмет). */
function requestNumber(parsed, text) {
  const num = parsed && parsed.invoice_number;
  if (num) return String(num).slice(0, 60);
  const t = String(text || '');
  const m = t.match(/заявк[аи]\s*(?:№|N)\s*([\w\-/]+)/i) || t.match(/№\s*([\w\-/]{3,})/);
  if (m) return String(m[1]).slice(0, 60);
  // Фолбэк: дата документа — «Заявка от 16.11.2026».
  const d = t.match(/(\d{2})\.(\d{2})\.(\d{4})/);
  return d ? `Заявка от ${d[1]}.${d[2]}.${d[3]}` : 'Заявка';
}

/** Дата документа: из parsed или первая дата в тексте. */
function requestDate(parsed, text) {
  if (parsed && parsed.invoice_date) return parsed.invoice_date;
  const t = String(text || '');
  const m = t.match(/(\d{2})\.(\d{2})\.(\d{4})/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/** Наши реквизиты — чтобы не взять себя в исполнители. */
async function companyInn(db) {
  try {
    const r = await db.query(
      `SELECT (value_json::jsonb)->>'inn' AS inn FROM settings WHERE key='company_profile' LIMIT 1`);
    return String((r.rows[0] && r.rows[0].inn) || '').replace(/\D/g, '');
  } catch (_) { return ''; }
}

/**
 * Исполнитель заявки: тот, кому мы поручаем. Заявка приходит НА нашу почту
 * от исполнителя, поэтому контрагент = отправитель письма (или payee из
 * разбора). Наше собственное имя отбрасываем.
 */
function resolveExecutor(parsed, email, ownInn) {
  const cpInn = String((parsed && parsed.inn) || '').replace(/\D/g, '');
  const cpName = String((parsed && (parsed.counterparty_name || parsed.payee_name)) || '').trim();
  if (cpInn && ownInn && cpInn === ownInn) return { name: cpName || null, inn: null };
  if (cpName) return { name: cpName, inn: cpInn || null };
  const from = String((email && (email.from_name || email.from_email)) || '').trim();
  return { name: from || null, inn: null };
}

/**
 * Создать строку заявки в реестре.
 *
 * @returns {Promise<{docId:number, reason:string}>}
 */
async function createRequestFromEmail(db, opts) {
  const {
    email, parsed = {}, text = '', emailId = null, attachmentId = null,
    filePath = null, fileName = null, userId = null, log = console, dryRun = false,
  } = opts || {};

  const ownInn = await companyInn(db);
  const kind = detectRequestKind(text);
  const route = extractRoute(text);
  const terms = detectTerms(text);
  const period = extractPeriod(text);
  const number = requestNumber(parsed, text);
  const date = requestDate(parsed, text);
  const exec = resolveExecutor(parsed, email, ownInn);
  // V498: сумма заявки. ИИ может не заполнить `amount_gross` (у заявок нет
  // строки «Итого к оплате»), но позиции он разбирает: 10 м³ × 4 500 = 45 000.
  // Считаем сумму из строк, иначе INSERT падал на NOT NULL amount_gross.
  const lineSum = (Array.isArray(parsed.lines) ? parsed.lines : [])
    .reduce((s, l) => s + (Number(l && l.sum) || (Number(l.quantity) * Number(l.unit_price)) || 0), 0);
  let amount = Number(parsed.amount_gross) > 0 ? Number(parsed.amount_gross) : null;
  if (!amount && lineSum > 0) amount = Math.round(lineSum * 100) / 100;
  // Последний резерв: сумма в тексте («ИТОГО 45 000», «на сумму 45 000 руб.»).
  if (!amount) {
    const m = String(text || '').match(/(?:итого|всего|на сумму|стоимость)[^\d]{0,20}([\d\s]{3,})(?:[.,](\d{2}))?/i);
    if (m) {
      const v = parseFloat(String(m[1]).replace(/\s/g, '').replace(',', '.') + (m[2] ? '.' + m[2] : ''));
      if (Number.isFinite(v) && v > 0) amount = Math.round(v * 100) / 100;
    }
  }
  const items = Array.isArray(parsed.lines) ? parsed.lines : [];

  log.info?.(`[request] ${number} · ${kind} · ${exec.name || '?'} · ${amount || '?'} ₽`
    + ` · ${terms}${period ? ' · ' + period : ''}`);

  if (dryRun) return { docId: null, reason: 'dry_run', kind, number, exec, amount, terms, period, route };

  // Идемпотентность: та же заявка из того же письма уже создана?
  if (emailId && attachmentId) {
    const seen = await db.query(
      `SELECT id FROM doc_registry
        WHERE deleted_at IS NULL AND package_type = 'request'
          AND receive_channel = 'email'
          AND comment_text LIKE $1 LIMIT 1`,
      [`%mail:${emailId}/${attachmentId}%`]);
    if (seen.rows[0]) return { docId: seen.rows[0].id, reason: 'already' };
  }

  const ins = await db.query(
    `INSERT INTO doc_registry (
       dir, package_type, ops_status, pay_status, invoice_number, invoice_date,
       counterparty_name, counterparty_inn, amount_gross, amount_net, vat_amount, has_vat,
       spend_kind, doc_owner_id, created_by, updated_by, receive_channel, comment_text,
       request_kind, request_route, request_terms, request_period,
       original_path_url, parse_engine
     ) VALUES (
       'in','request','draft','none',$1,$2::date,
       $3,$4,$5,$5,0,false,       'other',$6,$6,$6,'email',$7,
       $8,$9,$10,$11,
       $12,$13
     ) RETURNING id`,
    [
      number, date,
      exec.name, exec.inn, amount,
      userId,
      // Служебная пометка для идемпотентности — в комментарии, не в UI.
      `Заявка${emailId ? ` · mail:${emailId}/${attachmentId || ''}` : ''}`,
      kind, route, terms, period,
      filePath, 'classifier',
    ]);
  const docId = ins.rows[0].id;

  // Вложение — тем же путём, что у счетов (ACL-роут отдаёт по original_path_url).
  if (attachmentId) {
    await db.query(
      `UPDATE doc_registry
          SET attachments = $2::jsonb, updated_at = NOW()
        WHERE id = $1`,
      [docId, JSON.stringify([{
        name: fileName || 'заявка.pdf',
        path: filePath,
        kind: 'request',
        email_id: emailId,
        attachment_id: attachmentId,
      }])]).catch(() => { /* вложение не критично */ });
  }

  // Позиции из разбора (если ИИ нашёл строки) — для карточки заявки.
  if (items.length) {
    await db.query(
      `UPDATE doc_registry SET parse_warnings = $2::jsonb WHERE id = $1`,
      [docId, JSON.stringify({ request_lines: items })]).catch(() => {});
  }

  // Журнал intake: своя ветка, чтобы повторный прогон не создал вторую заявку.
  if (emailId && attachmentId) {
    await db.query(
      `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, doc_id, error)
       VALUES ($1,$2,'request',$3::jsonb,$4,$5)
       ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
       DO NOTHING`,
      [emailId, attachmentId, JSON.stringify(parsed), docId, `request:${kind}`]).catch(() => {});
  }

  return { docId, reason: 'created', kind, number, exec, amount, terms, period, route };
}

/**
 * Создать/привязать строку заявки из мастерa оплаты (десктоп/моб).
 *
 * В отличие от email-контура: сразу ставим payment_invoice_id и
 * payment_invoices.doc_registry_id — директор видит «это заявка» через JOIN.
 */
async function createRequestFromPayment(db, opts) {
  const {
    payment = {}, text = '', parsed = {},
    filePath = null, fileName = null, userId = null, log = console,
  } = opts || {};
  const paymentId = payment.id;
  if (!paymentId) throw new Error('payment.id обязателен');

  // Уже связана со строкой-заявкой?
  if (payment.doc_registry_id) {
    const cur = await db.query(
      `SELECT id, package_type FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`,
      [payment.doc_registry_id]);
    if (cur.rows[0] && String(cur.rows[0].package_type) === 'request') {
      return { docId: cur.rows[0].id, reason: 'already_linked' };
    }
  }
  const byPi = await db.query(
    `SELECT id FROM doc_registry
      WHERE deleted_at IS NULL AND package_type='request' AND payment_invoice_id=$1
      LIMIT 1`, [paymentId]);
  if (byPi.rows[0]) {
    await db.query(
      `UPDATE payment_invoices SET doc_registry_id=$2, updated_at=NOW() WHERE id=$1`,
      [paymentId, byPi.rows[0].id]).catch(() => {});
    return { docId: byPi.rows[0].id, reason: 'already' };
  }

  const ownInn = await companyInn(db);
  const kind = detectRequestKind(text);
  const route = extractRoute(text);
  const terms = detectTerms(text);
  const period = extractPeriod(text);
  const number = payment.invoice_number || requestNumber(parsed, text);
  const date = payment.invoice_date || requestDate(parsed, text);
  const execName = payment.supplier_name
    || resolveExecutor(parsed, null, ownInn).name
    || 'Исполнитель';
  const execInn = payment.counterparty_inn
    || String((parsed && parsed.inn) || '').replace(/\D/g, '')
    || null;
  let amount = Number(payment.amount) > 0 ? Number(payment.amount) : null;
  if (!amount) {
    const lineSum = (Array.isArray(parsed.lines) ? parsed.lines : [])
      .reduce((s, l) => s + (Number(l && l.sum) || (Number(l.quantity) * Number(l.unit_price)) || 0), 0);
    if (lineSum > 0) amount = Math.round(lineSum * 100) / 100;
  }
  if (!amount && Number(parsed.amount_gross) > 0) amount = Number(parsed.amount_gross);

  log.info?.(`[request:pay] PI#${paymentId} · ${number} · ${kind} · ${execName} · ${amount || '?'} ₽`);

  const scanUrl = filePath || payment.file_path || null;
  const scanAttach = scanUrl
    ? JSON.stringify([{
      url: scanUrl,
      name: fileName || payment.file_name || 'заявка.pdf',
      source: 'payment_invoice',
      kind: 'request',
    }])
    : '[]';

  const ins = await db.query(
    `INSERT INTO doc_registry (
       dir, package_type, ops_status, pay_status, invoice_number, invoice_date,
       counterparty_name, counterparty_inn, amount_gross, amount_net, vat_amount, has_vat,
       spend_kind, doc_owner_id, created_by, updated_by, receive_channel, comment_text,
       request_kind, request_route, request_terms, request_period,
       payment_invoice_id, original_path_url, attachments, parse_engine,
       dept_code
     ) VALUES (
       'in','request','draft','none',$1,$2::date,
       $3,$4,$5,$5,0,false,
       COALESCE($14,'other'),$6,$6,$6,'upload',$7,
       $8,$9,$10,$11,
       $12,$13,COALESCE($15::jsonb,'[]'::jsonb),'classifier',
       $16
     ) RETURNING id`,
    [
      number, date,
      execName, execInn, amount,
      userId || payment.created_by || 1,
      payment.comment_text || `Заявка из мастера оплаты · PI#${paymentId}`,
      kind, route, terms, period,
      paymentId, scanUrl, payment.spend_kind || 'other',
      scanAttach,
      payment.dept_code || null,
    ]);
  const docId = ins.rows[0].id;
  await db.query(
    `UPDATE payment_invoices SET doc_registry_id=$2, updated_at=NOW() WHERE id=$1`,
    [paymentId, docId]).catch(() => {});

  // Сумму/номер в PI, если ещё пусто.
  const patch = [];
  const vals = [paymentId];
  if (!(Number(payment.amount) > 0) && amount > 0) {
    vals.push(amount); patch.push(`amount=$${vals.length}`);
  }
  if (!payment.invoice_number && number) {
    vals.push(number); patch.push(`invoice_number=$${vals.length}`);
  }
  if (!payment.invoice_date && date) {
    vals.push(date); patch.push(`invoice_date=$${vals.length}::date`);
  }
  if (!payment.supplier_name || payment.supplier_name === 'Распознаётся…') {
    vals.push(execName); patch.push(`supplier_name=$${vals.length}`);
  }
  if (patch.length) {
    await db.query(
      `UPDATE payment_invoices SET ${patch.join(', ')}, updated_at=NOW() WHERE id=$1`,
      vals).catch(() => {});
  }

  return { docId, reason: 'created', kind, number, amount, terms, period, route };
}

module.exports = {
  createRequestFromEmail,
  createRequestFromPayment,
  detectRequestKind,
  extractRoute,
  detectTerms,
  extractPeriod,
  requestNumber,
  requestDate,
};
