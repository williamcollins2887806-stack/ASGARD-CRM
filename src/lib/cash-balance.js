'use strict';

/**
 * D-560r (тринадцатый L3-аудит 13.12.2026, класс «деньги»): единый источник
 * остатка кассы.
 *
 * ДЕФЕКТ. Остаток читали так:
 *   SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1
 * а `cash_balance_log.created_at` объявлен `DEFAULT now()`
 * (migrations/V035__cash_buh_enhancements.sql:19).
 *
 * В PostgreSQL `now()` — это `transaction_timestamp()`, время BEGIN, а НЕ время
 * вставки строки. Под конкуренцией транзакция, которая ждала
 * `pg_advisory_xact_lock`, стартовала РАНЬШЕ той, что её опередила: её
 * `created_at` МЕНЬШЕ, хотя строка записана позже. Читатель брал строку с
 * бо́льшим `created_at` — то есть УСТАРЕВШИЙ, завышенный остаток.
 *
 * Доказано детерминированно (tools/_audit_r13_repro.js, часть 1):
 *   T_early: BEGIN, ждёт lock   → пишет 900  (id=6012, created_at 07.543)
 *   T_late:  BEGIN позже, lock  → пишет 1000 (id=6011, created_at 07.543)
 *   ORDER BY created_at DESC → id=6011 → «1000.00», хотя последняя запись 900.00.
 *
 * Следствия: снимок `amount` перестаёт быть непрерывным
 * (`amount != prev + change_amount`), а лимит `amount > currentBalance`
 * пропускает выдачу сверх остатка — касса уходит в минус.
 *
 * ПОЧЕМУ `id DESC`, а не `created_at DESC`:
 *   `id` — SERIAL, монотонный в порядке фактической вставки. Порядок
 *   вставки и есть порядок применения изменений к остатку, поэтому последняя
 *   строка по `id` — всегда актуальный остаток. Для совместимости со старыми
 *   строками, где `id` мог быть вставлен вручную, добавлен тай-брейк по
 *   `created_at` — но именно как тай-брейк, а не как основной ключ.
 */

const LAST_BALANCE_SQL =
  'SELECT amount FROM cash_balance_log ORDER BY id DESC, created_at DESC LIMIT 1';

/**
 * D-568 (тринадцатый L3-аудит 13.12.2026): ЕДИНЫЙ ключ advisory-замка кассы.
 *
 * ДЕФЕКТ. Ключ был объявлен дважды и по-разному:
 *   src/routes/cash.js:81            → 42
 *   src/routes/payroll-dashboard.js  → 42
 *   src/services/approvalService.js  → hashtext('cash_balance_log') = −2125714703
 *
 * `pg_advisory_xact_lock(42)` и `pg_advisory_xact_lock(hashtext('cash_balance_log'))`
 * — два РАЗНЫХ мьютекса. Роут `PUT /api/cash/:id/issue` и сервис `issueCash`
 * друг друга не ждали: оба читали один и тот же остаток и оба писали от него.
 * Потерянное списание завышало учётный остаток, а по завышенному остатку
 * проходила выдача наличных сверх фактических денег.
 *
 * Доказательство (tools/_audit_r13_cash_race_http.js): 10 раундов, в 2 из них
 * учёт 700 ₽ при факте 400 ₽ — потеряно 600 ₽.
 *
 * Ключ живёт здесь, чтобы «одинаковый» был один по определению, а не по
 * договорённости в комментарии. Значение совпадает с прежним `42` в роутах —
 * так уже идущие транзакции не меняют пространство замков.
 */
const CASH_ADVISORY_LOCK_KEY = 42;

/** Взять замок кассы в текущей транзакции. */
async function lockCash(client) {
  await client.query('SELECT pg_advisory_xact_lock($1)', [CASH_ADVISORY_LOCK_KEY]);
}

/**
 * Текущий остаток кассы.
 * @param {{query: Function}} db — пул или клиент транзакции
 * @returns {Promise<number>}
 */
async function getCashBalance(db) {
  const r = await db.query(LAST_BALANCE_SQL);
  return r.rows[0] ? parseFloat(r.rows[0].amount) : 0;
}

/**
 * Последняя строка журнала целиком (остаток + метаданные).
 * @param {{query: Function}} db
 */
async function getLastCashEntry(db) {
  const r = await db.query(
    'SELECT id, amount, change_amount, change_type, description, created_at '
    + 'FROM cash_balance_log ORDER BY id DESC, created_at DESC LIMIT 1');
  return r.rows[0] || null;
}

module.exports = { LAST_BALANCE_SQL, getCashBalance, getLastCashEntry, CASH_ADVISORY_LOCK_KEY, lockCash };
