-- V541: личная корректировка баланса подотчёта + атрибуция движений главной кассы.
--
-- ЗАЧЕМ. Заказчик 02.12.2026: «у каждого должна быть кнопка корректировки баланса,
-- каждая роль должна иметь возможность скорректировать свой баланс как в + так и в −
-- с причиной почему, и это отразится в выписке и в директорской тоже. Например, когда
-- мы запустим систему, у людей уже есть деньги на руках и им нужно как-то ввести
-- их текущий баланс».
--
-- ПОЧЕМУ ОТДЕЛЬНАЯ ТАБЛИЦА, а не колонка в cash_balance_log:
--   cash_balance_log — журнал ГЛАВНОЙ кассы компании (сейф). Личная корректировка
--   сейф не двигает: деньги у сотрудника на руках, а не в кассе. Смешать их значило бы
--   ломать баланс компании. Поэтому отдельная таблица, но в тех же формулах баланса
--   подотчёта (src/lib/pm-balance.js) — со знаком.
--
-- ЗНАК. amount может быть отрицательным: +N «остаток на руках на дату запуска»,
-- −M «ошибка прошлой записи». В выписке строка source_kind=holder_adjust.

CREATE TABLE IF NOT EXISTS cash_holder_adjustments (
  id          bigserial PRIMARY KEY,
  user_id     integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount      numeric(14,2) NOT NULL,
  reason      text NOT NULL,
  created_by  integer REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT cash_holder_adjustments_amount_nonzero CHECK (amount <> 0),
  CONSTRAINT cash_holder_adjustments_reason_not_blank CHECK (length(btrim(reason)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_cash_holder_adjustments_user_date
  ON cash_holder_adjustments (user_id, created_at);

COMMENT ON TABLE cash_holder_adjustments IS
  'Личная корректировка баланса подотчёта (+/− с причиной). Не двигает главную кассу. V541, 03.12.2026.';
COMMENT ON COLUMN cash_holder_adjustments.amount IS
  'Со знаком: + пополнение личного учёта, − списание/исправление.';
COMMENT ON COLUMN cash_holder_adjustments.reason IS
  'Обязательная причина — в выписке и в директорском журнале.';
COMMENT ON COLUMN cash_holder_adjustments.created_by IS
  'Кто внёс (может отличаться от user_id при вводе «за сотрудника» бухгалтерией).';

-- Атрибуция движений главной кассы: кто физически принёс / забрал деньги.
-- BUH может записать «принёс Иванов, 50 000» — иначе в журнале только имя того,
-- кто нажал кнопку, и вопрос «кто принёс» остаётся без ответа.
ALTER TABLE cash_balance_log
  ADD COLUMN IF NOT EXISTS counterparty_name text,
  ADD COLUMN IF NOT EXISTS counterparty_user_id integer REFERENCES users(id) ON DELETE SET NULL;

COMMENT ON COLUMN cash_balance_log.counterparty_name IS
  'Кто принёс/забрал наличные (свободный текст, если нет пользователя в системе).';
COMMENT ON COLUMN cash_balance_log.counterparty_user_id IS
  'Кто принёс/забрал наличные (сотрудник), если выбран из справочника.';

-- ── Служебная «bucket»-заявка для списаний без аванса ──────────────────
--
-- D-457: сотрудник без аванса (офис-менеджер потратила свои, новый ТО)
-- всё равно должен фиксировать трату. `cash_expenses` привязан к
-- `cash_requests` жёстким FK, поэтому нужна заявка-контейнер.
--
-- Ей нужен amount = 0: деньги ею не выдавались, она только держит расходы.
-- Прежний CHECK (amount > 0) такую строку не пропускал — ослабляем до >= 0.
-- Нулевая заявка НЕ завышает баланс (SUM по 0 = 0), а настоящие заявки
-- по-прежнему обязаны быть положительными (валидация в роуте POST /api/cash).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cash_requests_amount_check'
  ) THEN
    ALTER TABLE cash_requests DROP CONSTRAINT cash_requests_amount_check;
  END IF;
  ALTER TABLE cash_requests
    ADD CONSTRAINT cash_requests_amount_check CHECK (amount >= 0);
END $$;

COMMENT ON CONSTRAINT cash_requests_amount_check ON cash_requests IS
  'amount >= 0 с V541: ноль допустим только для служебной bucket-заявки (контейнер списаний без аванса). Обычные заявки проверяются в роуте (amount > 0).';

