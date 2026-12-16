'use strict';

/**
 * cash-spend.js — общая логика списания с личного контура (D-457).
 *
 * ВЫНЕСЕНО ИЗ РОУТОВ, потому что одинаково нужно:
 *   - POST /api/cash/quick-expense   (старый путь HEAD_TO)
 *   - POST /api/cash/spend           (единая вкладка «Списать»)
 *   - POST /api/cash/:id/expense     (чек по заявке)
 *
 * ТРИ ПРАВИЛА, которые здесь и держатся:
 *
 * 1. ОДНА ТРАТА — ОДИН ДЕБИТ. Баланс подотчёта (calcPmBalance) складывается из
 *    cash_expenses + worker_payments + work_expenses. Если записать трату в две
 *    таблицы, человек увидит двойное списание. Каждый кейс пишет РОВНО в одну.
 *
 * 2. BUCKET-ЗАЯВКА. cash_expenses жёстко привязан к cash_requests (FK +
 *    ON DELETE CASCADE). Сотрудник без аванса (офис-менеджер потратила свои,
 *    новый ТО) всё равно должен уметь зафиксировать трату. Заводим служебную
 *    заявку: amount = 0 (у bucket нет выданных денег), status = 'received'.
 *    Баланс она не завышает — 0 ₽, а расход учитывается.
 *
 * 3. ПРИЧИНА ОБЯЗАТЕЛЬНА. Любая ручная трата и корректировка без описания —
 *    это строка в выписке, по которой директор не поймёт, куда ушли деньги.
 */

//: Признак служебной заявки-контейнера. По этой строке UI и отчёты понимают,
//: что заявка создана системой, а не человеком (её не надо согласовывать).
const BUCKET_PURPOSE = 'Личные и операционные списания (служебная запись)';

/**
 * Вернуть id открытого контейнера (received/reporting) или создать новый.
 * @param {*} db
 * @param {number} userId
 * @param {string} [type] 'other' | 'office' — тип в cash_requests
 * @returns {Promise<number>} request_id
 */
async function ensureBucketRequest(db, userId, type = 'other') {
  const { rows: openRows } = await db.query(`
    SELECT id FROM cash_requests
    WHERE user_id = $1
      AND status IN ('received', 'reporting')
    ORDER BY CASE WHEN purpose = $2 THEN 0 ELSE 1 END, created_at DESC
    LIMIT 1
  `, [userId, BUCKET_PURPOSE]);

  if (openRows.length) return openRows[0].id;

  // amount = 0 осознанно: bucket не «выдаёт» деньги, он только контейнер
  // для расходов. Иначе баланс подотчёта вырос бы на пустом месте.
  const { rows: created } = await db.query(`
    INSERT INTO cash_requests
      (user_id, type, amount, purpose, status, received_at, created_at, updated_at)
    VALUES ($1, $2, 0, $3, 'received', NOW(), NOW(), NOW())
    RETURNING id
  `, [userId, type, BUCKET_PURPOSE]);

  return created[0].id;
}

/**
 * Записать расход на объект так, чтобы он попал И в баланс подотчётника,
 * И в себестоимость работы. Это `work_expenses` с явным paid_by.
 *
 * Почему не cash_expenses: у cash_expenses нет work_id, поэтому расход
 * «испарялся» из карточки работы (главный разрыв до D-457).
 */
async function insertHolderWorkExpense(db, {
  workId, amount, description, category = 'cash', subcategory = null,
  paymentMethod = 'cash', paidBy, createdBy, date = null, receiptUrl = null,
  sourceKey = null
}) {
  const { insertWorkExpense } = require('../services/work-expense-writer');
  return insertWorkExpense(db, {
    work_id: workId,
    category,
    subcategory,
    amount,
    description,
    payment_method: paymentMethod,
    paid_by: paidBy,
    created_by: createdBy != null ? createdBy : paidBy,
    date: date || new Date().toISOString().slice(0, 10),
    receipt_url: receiptUrl,
    source_table: sourceKey ? 'cash_spend' : 'cash_spend',
    source_key: sourceKey,
  });
}

module.exports = {
  BUCKET_PURPOSE,
  ensureBucketRequest,
  insertHolderWorkExpense,
};
