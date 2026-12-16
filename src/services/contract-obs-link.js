'use strict';

/**
 * src/services/contract-obs-link.js
 *
 * V493: договор в реестре `contracts` ↔ строка лимита в `subcontract_agreements`.
 *
 * ЗАЧЕМ. Заказчик 14.11.2026: «резонно сначала выбрать контрагента-заказчика,
 * далее показать все договора с ним, а не хардкодить; нужна пометка ОБС».
 * До этого договоры жили в двух таблицах: 176 реальных в `contracts` и две
 * специальные строки в `subcontract_agreements`. Модалка письма читала только
 * вторые — в списке было два договора, и создать новый было нечем.
 *
 * РЕШЕНИЕ. `contracts` — единственный реестр, ОБС — флаг договора. Но лимит
 * существенности и FK `doc_registry.subcontract_id` завязаны на
 * `subcontract_agreements`, поэтому для каждого ОБС-договора заводим (или
 * находим) парную строку лимита и храним ссылку в `obs_agreement_id`.
 *
 * Функции не бросают наружу: вызывающий решает, критично ему это или нет.
 */

const { logError } = require('../lib/log-error');

/** Нормализация номера договора: «КР-433п26» === «кр 433 п26». */
function normNumber(v) {
  return String(v || '').toUpperCase().replace(/[^0-9A-ZА-ЯЁ]/g, '');
}

/** Дата в YYYY-MM-DD или null. */
function isoDate(v) {
  if (!v) return null;
  const s = String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const dt = new Date(v);
    return isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
  }
  return s;
}

/**
 * Найти или создать строку лимита для ОБС-договора из реестра.
 *
 * @param {object} db   — пул или клиент транзакции
 * @param {object} c    — строка/поля договора: id, number, start_date,
 *                        counterparty_name, customer_inn, obs_limit, work_id
 * @param {{log?:object}} [opts]
 * @returns {Promise<number|null>} id строки subcontract_agreements
 */
async function ensureObsAgreement(db, c, opts = {}) {
  const log = opts.log || console;
  if (!c || !c.id) return null;
  const number = String(c.number || '').trim();
  const date = isoDate(c.start_date);
  if (!number || !date) {
    log.warn?.(`[contract-obs] договор #${c.id}: без номера или даты — лимит не заводим`);
    return null;
  }
  const limit = Number(c.obs_limit != null ? c.obs_limit : c.amount) || 0;
  const party = String(c.counterparty_name || c.customer_name || '').trim() || null;
  const inn = String(c.customer_inn || '').replace(/\D/g, '') || null;

  // 1. Уже связан — проверяем, что строка жива.
  const linked = await db.query(
    `SELECT id FROM subcontract_agreements WHERE id = $1`, [Number(c.obs_agreement_id) || 0]);
  if (linked.rows[0]) {
    await db.query(
      `UPDATE subcontract_agreements
          SET number=$2, agreement_date=$3, customer_name=$4, customer_inn=$5,
              limit_amount=$6, work_id=$8, is_active=COALESCE($9, is_active),
              updated_at=NOW()
        WHERE id=$1`,
      [linked.rows[0].id, number, date, party, inn, limit,
        null, c.work_id || null, c.is_active === undefined ? null : !!c.is_active]);
    return linked.rows[0].id;
  }

  // 2. Ищем по нормализованному номеру + дате (номер пишут по-разному).
  const all = await db.query(`SELECT id, number, agreement_date FROM subcontract_agreements`);
  const hit = (all.rows || []).find((r) => normNumber(r.number) === normNumber(number)
    && isoDate(r.agreement_date) === date);
  if (hit) {
    await db.query(
      `UPDATE subcontract_agreements
          SET customer_name=COALESCE(customer_name,$2), customer_inn=COALESCE(customer_inn,$3),
              limit_amount=$4, work_id=COALESCE($5, work_id),
              is_active=COALESCE($6, is_active), updated_at=NOW()
        WHERE id=$1`,
      [hit.id, party, inn, limit, c.work_id || null,
        c.is_active === undefined ? null : !!c.is_active]);
    return hit.id;
  }

  // 3. Создаём. UNIQUE(number, agreement_date) защищает от гонки.
  try {
    const ins = await db.query(
      `INSERT INTO subcontract_agreements
         (number, agreement_date, customer_name, customer_inn, work_id,
          limit_amount, currency, note, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,'RUB',$7,$8)
       RETURNING id`,
      [number, date, party, inn, c.work_id || null, limit,
        `Создан из реестра договоров (#${c.id})`, c.is_active !== false]);
    return ins.rows[0].id;
  } catch (e) {
    if (e.code === '23505') {
      // Параллельно создали — забираем существующую.
      const again = await db.query(
        `SELECT id FROM subcontract_agreements
          WHERE upper(regexp_replace(number,'[^0-9A-Za-zА-Яа-яЁё]','','g'))
              = upper(regexp_replace($1,'[^0-9A-Za-zА-Яа-яЁё]','','g'))
            AND agreement_date = $2::date LIMIT 1`, [number, date]);
      if (again.rows[0]) return again.rows[0].id;
    }
    log.warn?.(`[contract-obs] не удалось завести лимит: ${e && e.message}`);
    return null;
  }
}

/**
 * Синхронизировать один договор реестра: пометить ОБС и завести лимит.
 * @returns {Promise<object>} обновлённая строка contracts (или исходная)
 */
async function syncContract(db, contractId, opts = {}) {
  const log = opts.log || console;
  const r = await db.query(
    `SELECT id, number, start_date, counterparty_name, customer_name, customer_inn,
            amount, work_id, is_obs, obs_limit, obs_agreement_id, is_active
       FROM contracts WHERE id=$1`, [contractId]);
  const c = r.rows[0];
  if (!c) return null;

  if (!c.is_obs) {
    // Сняли пометку: лимит больше не нужен, но строку не удаляем —
    // на неё могут ссылаться уже проведённые счета.
    if (c.obs_agreement_id) {
      await db.query(`UPDATE contracts SET obs_agreement_id=NULL, obs_limit=NULL WHERE id=$1`, [c.id]);
    }
    return Object.assign({}, c, { obs_agreement_id: null, obs_limit: null });
  }

  const agreementId = await ensureObsAgreement(db, c, { log });
  if (agreementId) {
    await db.query(
      `UPDATE contracts SET obs_agreement_id=$2, obs_limit=$3, updated_at=NOW() WHERE id=$1`,
      [c.id, agreementId, Number(c.obs_limit != null ? c.obs_limit : c.amount) || 0]);
  }
  return Object.assign({}, c, { obs_agreement_id: agreementId });
}

module.exports = { ensureObsAgreement, syncContract, normNumber, isoDate };
