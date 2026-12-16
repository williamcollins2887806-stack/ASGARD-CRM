'use strict';

/**
 * src/services/closing-candidates.js
 *
 * V500: отбор счетов, у которых нет закрывающих документов.
 *
 * ЗАДАЧА (заказчик 17.11.2026): «все счета без закрывающих, ничего не скрываем;
 * чел сам решает, что запрашивать, когда выбирает список».
 *
 * ЧТО СЧИТАЕТСЯ «НЕТ ЗАКРЫВАЮЩИХ». Ровно то же, что в светофоре реестра —
 * `traffic.hasClosingDoc`: `sf_received_at` ИЛИ реальный документ в
 * `closing_json` (УПД/акт/чек/СФ/ТОРГ-12 или непустой валидный номер).
 * Считать иначе нельзя: реестр показывал бы «закрыто», а модалка предлагала
 * бы запрашивать. Один источник истины — `doc-traffic.closingDocSql`.
 *
 * ЧЕГО НЕ ДЕЛАЕМ:
 *   • не прячем свежие счета (они просто сняты с галочки по умолчанию);
 *   • не запрашиваем повторно чаще, чем раз в 7 дней (`sf_requested_at`);
 *   • не трогаем заявки (`package_type='request'`) — у них нет счёта;
 *   • не трогаем удалённые.
 */

const traffic = require('../lib/doc-traffic');
const closingDates = require('./closing-dates');
const { visibilitySql } = require('../lib/doc-visibility');

/** Сколько дней должно пройти, чтобы просить повторно по тому же счёту. */
const REQUEST_COOLDOWN_DAYS = 7;

/**
 * Список кандидатов, сгруппированный по контрагенту и кварталу.
 *
 * ВИДИМОСТЬ (жалоба заказчика 17.11.2026: «зачем я вижу все счета? я должен
 * видеть только свои, где я ответственный или руководитель проекта»).
 *
 * Модалка показывает РОВНО те счета, которые человек видит в реестре: та же
 * функция `visibilitySql`, что у `GET /api/doc-registry`. Раньше фильтра не
 * было вообще — РП видел все 260 счетов компании, включая чужие объекты.
 *
 * @param {object} db
 * @param {object} [opts] — { now, overdueDays, inn, supplierId, includeFresh,
 *                            limit, role, userId, scope }
 * @returns {Promise<{groups:Array, totals:object, generated_at:string}>}
 */
async function listCandidates(db, opts) {
  const o = opts || {};
  const limit = Math.min(Math.max(Number(o.limit) || 2000, 1), 5000);

  const params = [];
  const where = [
    `d.deleted_at IS NULL`,
    `d.dir = 'in'`,
    // Заявка — не счёт: закрывающих по ней не истребуют.
    `COALESCE(d.package_type,'invoice') <> 'request'`,
    // Уже есть закрывающий документ — не наш клиент.
    `NOT ${traffic.closingDocSql('d')}`,
  ];

  // Та же матрица видимости, что у реестра: ADMIN/BUH/офис/директора видят всё,
  // РП — только свои (doc_owner_id / pm_id / created_by), плюс общие группы.
  if (o.role && o.userId) {
    const vis = visibilitySql(params, o.role, o.userId, { scope: o.scope || 'mine' });
    if (vis) where.push(vis.replace(/^\s*AND\s+/i, ''));
  }

  if (o.inn) {
    params.push(String(o.inn).replace(/\D/g, ''));
    where.push(`regexp_replace(COALESCE(d.counterparty_inn,''), '\\D', '', 'g') = $${params.length}`);
  }
  if (o.supplierId) {
    params.push(Number(o.supplierId));
    where.push(`d.supplier_id = $${params.length}`);
  }
  if (!o.includeFresh) {
    // Не чаще раза в 7 дней: только что отправленный запрос не предлагаем снова.
    where.push(`(d.sf_requested_at IS NULL OR d.sf_requested_at < CURRENT_DATE - ${REQUEST_COOLDOWN_DAYS})`);
  }

  const { rows } = await db.query(
    `SELECT d.id, d.invoice_number, d.invoice_date, d.amount_gross, d.counterparty_name,
            d.counterparty_inn, d.supplier_id, d.ops_status, d.sf_due_at, d.payment_due_at,
            d.sf_requested_at, d.sf_received_at, d.created_at, d.closing_json,
            d.package_type, d.receive_channel, d.original_path_url,
            d.closing_request_id, d.closing_reply_summary, d.closing_reply_at,
            sup.canonical_name, sup.name_aliases, sup.email AS sup_email,
            sup.phone AS sup_phone, sup.closing_delivery, sup.originals_address
       FROM doc_registry d
       LEFT JOIN suppliers sup ON sup.id = d.supplier_id AND sup.deleted_at IS NULL
      WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(d.invoice_date, d.created_at::date) ASC NULLS LAST, d.id
      LIMIT $${params.length + 1}`, [...params, limit]);

  // ── Группировка ─────────────────────────────────────────────────────────
  const groups = new Map();
  for (const r of rows) {
    const c = closingDates.classify(r, { now: o.now, overdueDays: o.overdueDays });
    const inn = String(r.counterparty_inn || '').replace(/\D/g, '');
    // Ключ группы: ИНН, если он есть. Иначе карточка поставщика. Иначе имя.
    // Разные ИНН при одном имени — РАЗНЫЕ группы (см. «Безопасность труда»).
    const key = inn ? `inn:${inn}`
      : (r.supplier_id ? `sup:${r.supplier_id}` : `name:${String(r.counterparty_name || '').toLowerCase()}`);

    if (!groups.has(key)) {
      groups.set(key, {
        key,
        inn: inn || null,
        supplier_id: r.supplier_id || null,
        canonical_name: r.canonical_name
          || String(r.counterparty_name || '').trim() || 'Контрагент не распознан',
        named_as: [],       // встреченные написания (для подписи «в счетах встречается: …»)
        email: r.sup_email || null,
        phone: r.sup_phone || null,
        closing_delivery: r.closing_delivery || null,
        originals_address: r.originals_address || null,
        quarters: new Map(),
        docs: [],
      });
    }
    const g = groups.get(key);
    const shownName = String(r.counterparty_name || '').trim();
    if (shownName && shownName !== g.canonical_name && !g.named_as.includes(shownName)) {
      g.named_as.push(shownName);
    }
    // Почта из карточки приоритетнее: её человек мог поправить руками.
    if (!g.email && r.sup_email) g.email = r.sup_email;

    const doc = {
      id: r.id,
      invoice_number: r.invoice_number,
      invoice_date: r.invoice_date ? String(r.invoice_date).slice(0, 10) : null,
      amount: Number(r.amount_gross) || 0,
      ops_status: r.ops_status,
      receive_channel: r.receive_channel,
      has_scan: !!r.original_path_url,
      sf_requested_at: r.sf_requested_at ? String(r.sf_requested_at).slice(0, 10) : null,
      closing_request_id: r.closing_request_id || null,
      reply_summary: r.closing_reply_summary || null,
      reply_at: r.closing_reply_at || null,
      ...c,
    };
    g.docs.push(doc);

    const qk = c.quarter_key || 'no-date';
    if (!g.quarters.has(qk)) {
      g.quarters.set(qk, {
        key: qk,
        label: c.quarter_label || 'Без даты',
        is_current: !!c.is_current_quarter,
        docs: [],
      });
    }
    g.quarters.get(qk).docs.push(doc);
  }

  // ── Сборка ответа ───────────────────────────────────────────────────────
  const totals = {
    docs: 0, amount: 0, overdue_docs: 0, overdue_amount: 0,
    groups: 0, without_email: 0,
  };
  const out = [];

  for (const g of groups.values()) {
    const sum = closingDates.summarize(g.docs, { now: o.now, overdueDays: o.overdueDays });
    const quarters = [...g.quarters.values()]
      .sort((a, b) => String(a.key).localeCompare(String(b.key)))
      .map((q) => {
        const qs = closingDates.summarize(q.docs, { now: o.now, overdueDays: o.overdueDays });
        return { ...q, summary: qs };
      });

    // «Выбрано по умолчанию» = просроченные. Свежие видны, но сняты.
    const defaultIds = g.docs.filter((d) => d.overdue).map((d) => d.id);

    const item = {
      key: g.key,
      inn: g.inn,
      supplier_id: g.supplier_id,
      canonical_name: g.canonical_name,
      named_as: g.named_as.slice(0, 6),
      email: g.email,
      phone: g.phone,
      closing_delivery: g.closing_delivery,
      originals_address: g.originals_address,
      can_send: !!g.email,
      summary: sum,
      default_selected: defaultIds,
      quarters,
    };
    out.push(item);

    totals.groups++;
    totals.docs += sum.count;
    totals.amount += sum.amount;
    totals.overdue_docs += sum.overdue_count;
    totals.overdue_amount += sum.overdue_amount;
    if (!g.email) totals.without_email++;
  }

  // Кто просрочен сильнее — тот выше: письма в первую очередь туда.
  out.sort((a, b) => (b.summary.max_overdue_days || 0) - (a.summary.max_overdue_days || 0)
    || b.summary.overdue_amount - a.summary.overdue_amount);

  totals.amount = Math.round(totals.amount * 100) / 100;
  totals.overdue_amount = Math.round(totals.overdue_amount * 100) / 100;

  return {
    groups: out,
    totals,
    generated_at: new Date().toISOString(),
    overdue_days_threshold: Number.isFinite(o.overdueDays) ? o.overdueDays : closingDates.DEFAULT_OVERDUE_DAYS,
  };
}

/**
 * Проверка перед отправкой: какие счета можно включить в запрос.
 * Возвращает нормализованный список и причины отказа по каждому.
 *
 * Здесь важно не «оптимизировать»: если счёт уже получил закрывающий между
 * открытием модалки и нажатием «Отправить», его надо ИСКЛЮЧИТЬ, а не отправить
 * письмо с просьбой прислать уже присланное.
 */
async function validateSelection(db, docIds) {
  const ids = [...new Set((docIds || []).map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0))];
  if (!ids.length) return { valid: [], rejected: [], groups: [] };

  const { rows } = await db.query(
    `SELECT d.id, d.invoice_number, d.invoice_date, d.amount_gross, d.counterparty_name,
            d.counterparty_inn, d.supplier_id, d.ops_status, d.sf_due_at, d.payment_due_at,
            d.sf_requested_at, d.sf_received_at, d.created_at, d.closing_json,
            d.package_type, d.deleted_at,
            sup.canonical_name, sup.email AS sup_email, sup.phone AS sup_phone,
            sup.closing_delivery, sup.originals_address
       FROM doc_registry d
       LEFT JOIN suppliers sup ON sup.id = d.supplier_id AND sup.deleted_at IS NULL
      WHERE d.id = ANY($1::int[])`, [ids]);

  const byId = new Map(rows.map((r) => [r.id, r]));
  const valid = [];
  const rejected = [];

  for (const id of ids) {
    const r = byId.get(id);
    if (!r) { rejected.push({ id, reason: 'not_found' }); continue; }
    if (r.deleted_at) { rejected.push({ id, reason: 'deleted' }); continue; }
    if (String(r.package_type || '') === 'request') { rejected.push({ id, reason: 'is_request' }); continue; }
    if (traffic.hasClosingDoc(r)) { rejected.push({ id, reason: 'already_has_closing' }); continue; }
    valid.push(r);
  }

  // Группы по контрагенту — для письма и проверки наличия почты.
  const groups = new Map();
  for (const r of valid) {
    const inn = String(r.counterparty_inn || '').replace(/\D/g, '');
    const key = inn ? `inn:${inn}` : (r.supplier_id ? `sup:${r.supplier_id}` : `name:${String(r.counterparty_name || '').toLowerCase()}`);
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        inn: inn || null,
        supplier_id: r.supplier_id || null,
        canonical_name: r.canonical_name || String(r.counterparty_name || '').trim(),
        email: r.sup_email || null,
        phone: r.sup_phone || null,
        closing_delivery: r.closing_delivery || null,
        originals_address: r.originals_address || null,
        docs: [],
        amount: 0,
      });
    }
    const g = groups.get(key);
    g.docs.push({
      id: r.id,
      invoice_number: r.invoice_number,
      invoice_date: r.invoice_date ? String(r.invoice_date).slice(0, 10) : null,
      amount: Number(r.amount_gross) || 0,
    });
    g.amount += Number(r.amount_gross) || 0;
    if (!g.email && r.sup_email) g.email = r.sup_email;
    if (!g.phone && r.sup_phone) g.phone = r.sup_phone;
  }

  const groupList = [...groups.values()].map((g) => ({
    ...g,
    amount: Math.round(g.amount * 100) / 100,
    can_send: !!g.email,
  }));

  return { valid, rejected, groups: groupList };
}

module.exports = {
  listCandidates,
  validateSelection,
  REQUEST_COOLDOWN_DAYS,
};
