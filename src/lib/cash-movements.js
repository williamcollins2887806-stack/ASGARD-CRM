'use strict';

/**
 * cash-movements.js — единый сбор движений подотчёта для выписок.
 *
 * ЗАЧЕМ. UNION из шести источников (handovers, авансы, возвраты, чеки,
 * выплаты рабочим, расходы проекта) уже был скопирован в GET /api/cash/statement.
 * Директорской сводной выписке нужен тот же UNION, но сразу по многим людям.
 * Копия номер два неизбежно разъехалась бы с первой (класс дефектов «два
 * источника одной цифры», D-119).
 *
 * ПОЭТОМУ: здесь один SQL-шаблон, который принимает фильтр по holder'у —
 * либо один user_id, либо ничего (все). Личная выписка и сводная отличаются
 * только параметрами и пост-обработкой.
 *
 * ВАЖНО про баланс. `amount` у прихода положительный, у расхода отрицательный,
 * у info-строк (деньги компании, не из подотчёта) — положительный, но баланс
 * не меняет. Тип строки: income | outflow | info.
 */

/**
 * SQL для операций. Параметры:
 *   $1 — holder filter: number (один сотрудник) или NULL (все)
 *   $2 — from YYYY-MM-DD
 *   $3 — to   YYYY-MM-DD
 *
 * Для «всех» фильтры paid_by/w.pm_id заменяются на TRUE, а не на «= NULL»
 * (иначе не вернётся ничего — классическая ловушка).
 */
function buildOpsSql() {
  return `
    WITH ops AS (
      -- 1) handovers (приход от СЗ)
      SELECT
        h.received_at::date          AS d,
        'income'::text               AS type,
        'handover'::text             AS source,
        h.received_amount::numeric   AS amount,
        'Передача от СЗ'::text       AS category,
        COALESCE(e.fio, '—')::text   AS description,
        COALESCE(e.fio, '—')::text   AS counterparty,
        h.work_id                    AS work_id,
        w.work_title                 AS work_title,
        h.id                         AS ref_id,
        'pm_cash'::text              AS source_kind,
        true                         AS is_from_pm_cash,
        h.pm_user_id                 AS holder_user_id
      FROM worker_to_pm_handovers h
      LEFT JOIN employees e ON e.id = h.worker_id
      LEFT JOIN works w     ON w.id = h.work_id
      WHERE h.status IN ('received','partial')
        AND h.received_at IS NOT NULL
        AND h.received_at::date BETWEEN $2 AND $3
        AND ($1::int IS NULL OR h.pm_user_id = $1::int)

      UNION ALL
      -- 2) авансы из кассы компании
      SELECT
        cr.issued_at::date AS d,
        'income'::text AS type,
        'cash_request'::text AS source,
        COALESCE(cr.issued_amount, cr.amount)::numeric AS amount,
        'Аванс из кассы'::text AS category,
        LEFT(COALESCE(cr.purpose, ''), 200) AS description,
        'Касса Асгарда'::text AS counterparty,
        cr.work_id AS work_id,
        w.work_title AS work_title,
        cr.id AS ref_id,
        'pm_cash'::text AS source_kind,
        true AS is_from_pm_cash,
        cr.user_id AS holder_user_id
      FROM cash_requests cr
      LEFT JOIN works w ON w.id = cr.work_id
      WHERE cr.status IN ('money_issued','received','reporting','closed')
        AND cr.issued_at IS NOT NULL
        AND cr.issued_at::date BETWEEN $2 AND $3
        AND ($1::int IS NULL OR cr.user_id = $1::int)

      UNION ALL
      -- 2b) личные корректировки баланса (V541)
      SELECT
        cha.created_at::date AS d,
        CASE WHEN cha.amount >= 0 THEN 'income' ELSE 'outflow' END AS type,
        'holder_adjust'::text AS source,
        cha.amount::numeric AS amount,
        'Корректировка баланса'::text AS category,
        LEFT(COALESCE(cha.reason, ''), 200) AS description,
        COALESCE(cbu.name, '—')::text AS counterparty,
        NULL::int AS work_id,
        NULL::text AS work_title,
        cha.id AS ref_id,
        'holder_adjust'::text AS source_kind,
        true AS is_from_pm_cash,
        cha.user_id AS holder_user_id
      FROM cash_holder_adjustments cha
      LEFT JOIN users cbu ON cbu.id = cha.created_by
      WHERE cha.created_at::date BETWEEN $2 AND $3
        AND ($1::int IS NULL OR cha.user_id = $1::int)

      UNION ALL
      -- 3) подтверждённые возвраты в кассу
      -- V543: держательский возврат (user_id) или легаси-по-заявке.
      -- Владелец строки — COALESCE(crt.user_id, cr.user_id), ровно одно попадание.
      SELECT
        crt.confirmed_at::date,
        'outflow',
        'cash_return',
        (-crt.amount)::numeric,
        'Возврат в кассу Асгарда',
        LEFT(COALESCE(crt.note, ''), 200),
        'Касса Асгарда',
        cr.work_id,
        w.work_title,
        crt.id,
        'pm_cash'::text,
        true,
        COALESCE(crt.user_id, cr.user_id)
      FROM cash_returns crt
      LEFT JOIN cash_requests cr ON cr.id = crt.request_id
      LEFT JOIN works w ON w.id = cr.work_id
      WHERE crt.confirmed_at IS NOT NULL
        AND crt.confirmed_at::date BETWEEN $2 AND $3
        AND ($1::int IS NULL OR COALESCE(crt.user_id, cr.user_id) = $1::int)

      UNION ALL
      -- 4) расходы по подотчёту (чеки/быстрые траты)
      SELECT
        ce.expense_date::date,
        'outflow',
        'cash_expense',
        (-ce.amount)::numeric,
        COALESCE(ce.category, 'other'),
        LEFT(COALESCE(ce.description, ''), 200),
        NULL,
        cr.work_id,
        w.work_title,
        ce.id,
        'pm_cash'::text,
        true,
        cr.user_id
      FROM cash_expenses ce
      JOIN cash_requests cr ON cr.id = ce.request_id
      LEFT JOIN works w ON w.id = cr.work_id
      WHERE ce.expense_date IS NOT NULL
        AND ce.expense_date::date BETWEEN $2 AND $3
        AND ($1::int IS NULL OR cr.user_id = $1::int)

      UNION ALL
      -- 5) выплаты рабочим
      SELECT
        v.paid_at::date,
        CASE WHEN v.is_from_pm_cash THEN 'outflow' ELSE 'info' END AS type,
        'worker_payment',
        (CASE WHEN v.is_from_pm_cash THEN -v.amount ELSE v.amount END)::numeric,
        v.type,
        LEFT(COALESCE(v.comment, e.fio, ''), 200),
        COALESCE(e.fio, ''),
        v.work_id,
        w.work_title,
        v.id,
        v.source_kind::text,
        v.is_from_pm_cash,
        v.paid_by
      FROM worker_payment_source_v v
      LEFT JOIN employees e ON e.id = v.employee_id
      LEFT JOIN works w     ON w.id = v.work_id
      WHERE v.status IN ('paid','confirmed')
        AND v.type IN ('salary','bonus','per_diem','advance','penalty')
        AND v.paid_at IS NOT NULL
        AND v.paid_at::date BETWEEN $2 AND $3
        -- Скриптовый шум и авто-ФОТ в выписку подотчёта не тащим:
        -- директор видит только живые движения кассы, не архивы/автосуточные.
        AND COALESCE(v.payment_method, '') <> 'auto'
        AND COALESCE(v.comment, '') NOT LIKE '%[imprest-neutralize]%'
        AND COALESCE(v.comment, '') NOT LIKE '%[AUTO-MONTH]%'
        AND COALESCE(v.comment, '') NOT LIKE '%[nov-pd-settle%'
        AND COALESCE(v.comment, '') NOT LIKE '%[AUTO%'
        AND (
          $1::int IS NULL
          OR v.paid_by = $1::int
          OR (v.paid_by IS NULL AND w.pm_id = $1::int AND v.payment_method IN ('cash','card'))
          OR (NOT v.is_from_pm_cash AND w.pm_id = $1::int)
        )

      UNION ALL
      -- 6) расходы по проекту, оплаченные с рук подотчётника
      SELECT
        we.date::date,
        'outflow',
        'work_expense',
        (-we.amount)::numeric,
        COALESCE(we.category, 'other'),
        LEFT(COALESCE(we.description, we.supplier, ''), 200),
        we.supplier,
        we.work_id,
        w.work_title,
        we.id,
        'pm_cash'::text AS source_kind,
        true             AS is_from_pm_cash,
        COALESCE(we.paid_by, w.pm_id) AS holder_user_id
      FROM work_expenses we
      LEFT JOIN works w ON w.id = we.work_id
      WHERE COALESCE(we.source_table, '') NOT IN ('worker_payments')
        AND we.date IS NOT NULL
        AND we.date::date BETWEEN $2 AND $3
        -- Только каналы из подотчёта; auto/bank/self — ФОТ/компания, не лента кассы.
        AND we.payment_method IN ('cash','card','transfer')
        AND (
          $1::int IS NULL
          OR we.paid_by = $1::int
          OR (we.paid_by IS NULL AND w.pm_id = $1::int AND we.payment_method IN ('cash','card'))
        )
    )
    SELECT * FROM ops
    ORDER BY d ASC,
             (CASE WHEN type = 'income' THEN 0 WHEN type = 'outflow' THEN 1 ELSE 2 END),
             ref_id ASC
  `;
}

module.exports = { buildOpsSql };
