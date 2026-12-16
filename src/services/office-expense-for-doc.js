'use strict';

/**
 * V544 (03.12.2026): офисный расход по строке реестра — вынесено из роута
 * `doc-registry.js`, чтобы тот же код вызывала оплата счёта.
 *
 * Проблема, из-за которой вынесли: `ensureOfficeExpenseForDoc` вызывалась только
 * из PUT карточки реестра. Счёт оплачивали из очереди бухгалтерии — офисный
 * расход не появлялся вовсе, пока кто-нибудь не откроет карточку и не сохранит
 * её. Отчёты по подразделениям оставались без расхода.
 *
 * Правила (перенесены 1:1 из D-335, не менять по отдельности):
 *   1. только входящие, только spend_kind='office', без work_id;
 *   2. уже связан → возвращаем id;
 *   3. та же сумма + номер документа уже есть → связываем, не дублируем;
 *   4. статус: документ уже оплачен/в оплате → 'approved' (согласование
 *      пройдено), иначе 'pending'.
 *
 * @param {object} db       пул/клиент с .query(sql, params)
 * @param {object|null} log объект с .info/.warn (может быть null)
 * @param {object} doc      строка doc_registry
 * @param {number|null} userId
 * @returns {Promise<number|null>} id офисного расхода
 */
async function ensureOfficeExpenseForDoc(db, log, doc, userId) {
  if (!doc || !doc.id) return null;
  if (doc.office_expense_id) return doc.office_expense_id;
  if (String(doc.dir || '') !== 'in') return null;
  if (doc.work_id) return null;
  if (String(doc.spend_kind || '') !== 'office') return null;
  const amount = Number(doc.amount_gross) || 0;
  if (!(amount > 0)) return null;

  // Дубль по номеру + сумме (+дата, если известна).
  const invNo = String(doc.invoice_number || '').trim();
  const dup = await db.query(
    `SELECT id FROM office_expenses
      WHERE abs(amount - $1) < 0.01
        AND COALESCE(doc_number,'') = COALESCE($2,'')
        AND ($3::date IS NULL OR date = $3::date)
      LIMIT 1`, [amount, invNo, doc.invoice_date || null]);
  if (dup.rows[0]) {
    await db.query(
      `UPDATE doc_registry SET office_expense_id=$2, updated_at=NOW()
        WHERE id=$1 AND office_expense_id IS NULL`, [doc.id, dup.rows[0].id]);
    log?.info?.(`[doc-registry] офисный расход #${doc.id} связан с существующим #${dup.rows[0].id}`);
    return dup.rows[0].id;
  }

  // Историю (документ уже в оплате/оплачен) не гоним через согласование повторно.
  const alreadyApproved = ['wait_pay', 'wait_closing', 'wait_sf', 'paid'].includes(String(doc.ops_status || ''))
    || ['paid', 'wait', 'in_progress'].includes(String(doc.pay_status || ''));
  // D-336: категория по контрагенту, а не «прочее по умолчанию» — иначе расход
  // не виден в разрезе реестра офисных расходов.
  const { classifyOfficeCategory } = require('./office-category');
  const category = classifyOfficeCategory({
    counterparty: doc.counterparty_name,
    description: doc.comment_text
  });
  const { rows } = await db.query(
    `INSERT INTO office_expenses
       (category, description, amount, total_amount, vat_amount, date, supplier, counterparty,
        status, source, created_by, created_at, doc_number, document_number)
     VALUES ($9, $1, $2, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $5,
             $6, 'doc_hub', $7, NOW(), $8, $8)
     RETURNING id`,
    [
      doc.comment_text || `Счёт ${invNo || ('#' + doc.id)}${doc.counterparty_name ? ': ' + doc.counterparty_name : ''}`,
      amount,
      Number(doc.vat_amount) || 0,
      doc.invoice_date || null,
      doc.counterparty_name || null,
      alreadyApproved ? 'approved' : 'pending',
      userId || doc.created_by || null,
      invNo || null,
      category
    ]
  );
  const oeId = rows[0].id;
  await db.query(
    `UPDATE doc_registry SET office_expense_id=$2, updated_at=NOW()
      WHERE id=$1 AND office_expense_id IS NULL`, [doc.id, oeId]);
  log?.info?.(`[doc-registry] создан офисный расход #${oeId} по счёту #${doc.id} (${amount} ₽)`);
  return oeId;
}

module.exports = { ensureOfficeExpenseForDoc };
