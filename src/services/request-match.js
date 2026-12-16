'use strict';

/**
 * src/services/request-match.js
 *
 * V498: связка «заявка ↔ счёт».
 *
 * ЗАЧЕМ. Заказчик 16.11.2026: «когда мы согласовываем счёт, система должна
 * видеть, что есть заявка от такого контрагента на такую же сумму или в счёте
 * прописан номер заявки — они связываются. Чтобы не создавать новую строку.
 * А если автоматически не связались — галочка "есть заявка" и выбор заявок от
 * контрагента из списка, но только те, что без счёта».
 *
 * МОДЕЛЬ. Заявка — строка `doc_registry` с `package_type='request'`.
 * Счёт ссылается на неё через `request_linked_doc_id` (колонка на СЧЁТЕ
 * указывает на заявку? Нет — наоборот: заявка.`request_linked_doc_id` = id счёта).
 * Так один счёт закрывает одну заявку, а заявка без счёта имеет NULL.
 *
 * ПРАВИЛА ПОИСКА (по убыванию надёжности):
 *   1. В тексте счёта явно указан номер заявки → точное совпадение.
 *   2. Тот же контрагент (ИНН, иначе нормализованное имя) + сумма ±0,01 ₽.
 *   3. Тот же контрагент + одна-единственная незакрытая заявка.
 */

const dedup = require('./doc-dedup');

/** Сумма в копейках (без плавающих ошибок). */
function cents(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** Число из текста «заявка № 123», «по заявке 45/2026». */
function numberFromText(text) {
  const t = String(text || '');
  const m = t.match(/заявк[аиу]\s*(?:№|N)\s*([\w\-/]{2,})/i)
    || t.match(/по\s+заявке\s*([\w\-/]{2,})/i);
  return m ? String(m[1]).trim() : null;
}

/**
 * Кандидаты-заявки того же контрагента без счёта.
 *
 * @param {object} db
 * @param {{counterparty_inn?:string, counterparty_name?:string, excludeDocId?:number}} hint
 * @returns {Promise<Array<object>>}
 */
async function listOpenRequests(db, hint = {}) {
  const inn = String(hint.counterparty_inn || '').replace(/\D/g, '');
  const name = String(hint.counterparty_name || '').trim();
  const own = await dedup.ownInn(db);
  const normName = name ? dedup.normOrgName(name) : '';

  const params = [];
  const conds = [`d.deleted_at IS NULL`, `d.package_type = 'request'`,
    `d.request_linked_doc_id IS NULL`];
  if (hint.excludeDocId) {
    params.push(Number(hint.excludeDocId));
    conds.push(`d.id <> $${params.length}`);
  }

  const sql = `
    SELECT d.id, d.invoice_number, d.invoice_date, d.amount_gross, d.counterparty_name,
           d.counterparty_inn, d.request_kind, d.request_route, d.request_terms,
           d.request_period, d.original_path_url
      FROM doc_registry d
     WHERE ${conds.join(' AND ')}
     ORDER BY d.invoice_date DESC NULLS LAST, d.id DESC
     LIMIT 200`;
  const { rows } = await db.query(sql, params);

  // Фильтр по контрагенту — в JS: ИНН приоритетнее, имена сравниваем
  // нормализованно (кавычки и юрформы в счетах и заявках пишут по-разному).
  if (!inn && !normName) return rows;
  return rows.filter((r) => {
    const rInn = String(r.counterparty_inn || '').replace(/\D/g, '');
    if (inn && rInn) return inn === rInn;
    const rName = dedup.normOrgName(r.counterparty_name);
    if (normName && rName) return normName === rName;
    return !inn && !normName;
  });
}

/**
 * Найти заявку под входящий счёт.
 *
 * @param {object} db
 * @param {object} doc — { invoice_number, amount_gross, counterparty_inn, counterparty_name, comment_text, id }
 * @param {{text?:string}} [opts] — текст счёта (там может быть номер заявки)
 * @returns {Promise<{request:object|null, reason:string}>}
 */
async function findRequestForInvoice(db, doc = {}, opts = {}) {
  const text = String(opts.text || '');
  const reqNo = numberFromText(text);
  const targetCents = cents(doc.amount_gross);

  const candidates = await listOpenRequests(db, {
    counterparty_inn: doc.counterparty_inn,
    counterparty_name: doc.counterparty_name,
    excludeDocId: doc.id,
  });
  if (!candidates.length) return { request: null, reason: 'no_open_requests' };

  // 1. Номер заявки прямо в счёте — самый надёжный признак.
  if (reqNo) {
    const want = dedup.normDocNumber(reqNo);
    const hit = candidates.find((r) => dedup.normDocNumber(r.invoice_number) === want);
    if (hit) return { request: hit, reason: 'number_in_invoice' };
  }

  // 2. Сумма ±0,01 при том же контрагенте.
  if (targetCents > 0) {
    const bySum = candidates.filter((r) => cents(r.amount_gross) === targetCents);
    if (bySum.length === 1) return { request: bySum[0], reason: 'same_amount' };
    if (bySum.length > 1) {
      // Неоднозначно — не угадываем, отдаём человеку.
      return { request: null, reason: 'ambiguous_amount', candidates: bySum };
    }
  }

  // 3. Единственная незакрытая заявка этого контрагента.
  if (candidates.length === 1) return { request: candidates[0], reason: 'single_open_request' };

  return { request: null, reason: 'no_match', candidates };
}

/**
 * Связать счёт с заявкой (идемпотентно).
 *
 * @param {object} db
 * @param {number} invoiceDocId — строка-счёт
 * @param {number} requestDocId — строка-заявка
 * @param {{reason?:string, log?:object}} [opts]
 */
async function linkRequest(db, invoiceDocId, requestDocId, opts = {}) {
  const log = opts.log || console;
  const invId = Number(invoiceDocId);
  const reqId = Number(requestDocId);
  if (!invId || !reqId) throw new Error('linkRequest: нужны id счёта и заявки');

  const chk = await db.query(
    `SELECT id, package_type, request_linked_doc_id FROM doc_registry
      WHERE id IN ($1,$2) AND deleted_at IS NULL`, [invId, reqId]);
  const inv = chk.rows.find((r) => Number(r.id) === invId);
  const req = chk.rows.find((r) => Number(r.id) === reqId);
  if (!inv) throw new Error('Счёт не найден');
  if (!req) throw new Error('Заявка не найдена');
  if (req.package_type !== 'request') throw new Error('Это не заявка');
  if (req.request_linked_doc_id && Number(req.request_linked_doc_id) !== invId) {
    throw new Error('Заявка уже связана с другим счётом');
  }

  await db.query(
    `UPDATE doc_registry SET request_linked_doc_id = $2, updated_at = NOW() WHERE id = $1`,
    [reqId, invId]);

  // Обратная пометка в комментарии счёта — чтобы было видно в карточке без JOIN.
  await db.query(
    `UPDATE doc_registry
        SET comment_text = CASE
              WHEN COALESCE(comment_text,'') LIKE '%заявка #%' THEN comment_text
              ELSE COALESCE(comment_text,'') || ' · заявка #' || $2
            END,
            updated_at = NOW()
      WHERE id = $1`, [invId, reqId]).catch(() => {});

  log.info?.(`[request-match] счёт #${invId} ↔ заявка #${reqId} (${opts.reason || 'manual'})`);
  return { ok: true, invoice_doc_id: invId, request_doc_id: reqId };
}

/**
 * Автопривязка при intake счёта. Не бросает: связка не должна ломать разбор.
 * @returns {Promise<{linked:boolean, requestId?:number, reason?:string}>}
 */
async function autoLinkOnIntake(db, invoiceDoc, opts = {}) {
  try {
    if (!invoiceDoc || !invoiceDoc.id) return { linked: false, reason: 'no_doc' };
    const inv = await db.query(
      `SELECT id, invoice_number, amount_gross, counterparty_inn, counterparty_name,
              package_type, request_linked_doc_id
         FROM doc_registry WHERE id=$1`, [invoiceDoc.id]);
    const row = inv.rows[0];
    // Заявка сама на себя не ссылается; уже связанные не трогаем.
    if (!row || row.package_type === 'request') return { linked: false, reason: 'request_doc' };
    const exists = await db.query(
      `SELECT id FROM doc_registry WHERE request_linked_doc_id=$1 AND deleted_at IS NULL LIMIT 1`,
      [row.id]);
    if (exists.rows[0]) return { linked: true, requestId: exists.rows[0].id, reason: 'already' };

    const found = await findRequestForInvoice(db, row, { text: opts.text || '' });
    if (!found.request) return { linked: false, reason: found.reason };
    await linkRequest(db, row.id, found.request.id, { reason: found.reason, log: opts.log });
    return { linked: true, requestId: found.request.id, reason: found.reason };
  } catch (e) {
    (opts.log || console).warn?.(`[request-match] автосвязка: ${e && e.message}`);
    return { linked: false, reason: 'error' };
  }
}

module.exports = {
  findRequestForInvoice,
  listOpenRequests,
  linkRequest,
  autoLinkOnIntake,
  numberFromText,
  cents,
};
