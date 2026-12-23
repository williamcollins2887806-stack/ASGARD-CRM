'use strict';

/**
 * Договор ОБС по умолчанию: последний, который использовался в СРМ.
 *
 * Заказчик 22.12.2026: «когда директор выбирает оплата через ОБС, СРМ создаёт
 * письмо без договора ОБС, а должна брать последний, который использовался в
 * СРМ». Раньше при пустом subcontract_id письмо уходило без основания
 * («Настоящим сообщаем…» без «на основании Договора субподряда № …»), и
 * Word/PDF получались без договора.
 *
 * Выбор детерминированный:
 *   1. действующие ОБС-договоры (subcontract_agreements.is_active);
 *   2. сначала — тот, что позже всех использован в ОБС-счетах реестра;
 *   3. если последний использованный не покрывает сумму — последний
 *      действующий, у которого остатка хватает (чтобы письмо не падало по
 *      лимиту из-за устаревшего выбора);
 *   4. иначе — последний использованный (ошибка лимита будет честной).
 */

async function pickLastUsedSubcontractId(db, opts = {}) {
  const amount = Number(opts.amount) || 0;
  try {
    const r = await db.query(
      `SELECT a.id, a.number, s.remaining, s.exhausted,
              (SELECT MAX(d.created_at) FROM doc_registry d
                WHERE d.subcontract_id = a.id
                  AND d.payment_source = 'obs'
                  AND d.deleted_at IS NULL
                  AND d.package_type = 'invoice') AS last_used_at
         FROM subcontract_agreements a,
              LATERAL subcontract_limit_state(a.id) s
        WHERE a.is_active = TRUE
        ORDER BY last_used_at DESC NULLS LAST,
                 a.agreement_date DESC NULLS LAST,
                 a.id DESC`
    );
    const rows = r.rows || [];
    if (!rows.length) return null;
    const lastUsed = rows[0];
    const lastCovers = !lastUsed.exhausted && Number(lastUsed.remaining) >= amount;
    if (!amount || lastCovers) {
      return Number(lastUsed.id) || null;
    }
    const covers = rows.find((x) => !x.exhausted && Number(x.remaining) >= amount);
    if (covers) return Number(covers.id) || null;
    return Number(lastUsed.id) || null;
  } catch (e) {
    console.warn('[obs-contract-default] не удалось выбрать договор ОБС: ' + (e && e.message));
    return null;
  }
}

module.exports = { pickLastUsedSubcontractId };
