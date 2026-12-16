-- V511: контроль невыполненных обещаний «пришлю запрос на почту».
--
-- ПРОБЛЕМА (жалоба 22.11.2026). Клиент говорит: «сейчас отправлю ТЗ на почту»
-- или «пришлю запрос». Разговор заканчивается, все расходятся. Через день
-- выясняется, что письмо не пришло — и никто не проверил, потому что проверять
-- было некому и незачем: в CRM не осталось следа «мы ждём письмо».
--
-- РЕШЕНИЕ. Фиксируем обещание как обязательство со сроком. Через 24 часа
-- планировщик проверяет: появилось ли в CRM письмо/заявка от этого клиента.
-- Если нет — уведомление тому, кто говорил с клиентом, с напоминанием
-- «такого-то числа был звонок, обещали прислать, ничего не пришло,
-- перезвоните: номер».

CREATE TABLE IF NOT EXISTS promised_inbound (
  id                SERIAL PRIMARY KEY,

  -- Откуда обещание
  call_id           INTEGER REFERENCES call_history(id) ON DELETE CASCADE,
  pre_tender_id     INTEGER REFERENCES pre_tender_requests(id) ON DELETE SET NULL,

  -- Кто и что обещал
  contact_name      VARCHAR(255),
  contact_phone     VARCHAR(40),
  contact_email     VARCHAR(255),
  company           VARCHAR(500),
  -- Что именно ждём: 'docs' (ТЗ/документы), 'request' (заявка/запрос),
  -- 'email' (письмо), 'other'
  expect_kind       VARCHAR(20) NOT NULL DEFAULT 'docs',
  expectation_note  TEXT,

  -- Кому отвечать (тот, кто вёл разговор)
  owner_user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,

  -- Сроки
  promised_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  due_at            TIMESTAMPTZ NOT NULL,
  checked_at        TIMESTAMPTZ,
  remind_count      INTEGER NOT NULL DEFAULT 0,
  last_reminded_at  TIMESTAMPTZ,

  -- Чем закончилось
  status            VARCHAR(20) NOT NULL DEFAULT 'waiting',
  resolved_by       VARCHAR(30),   -- 'email' | 'pre_tender' | 'call' | 'manual' | 'expired'
  resolved_ref      TEXT,
  resolved_at       TIMESTAMPTZ,

  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW(),

  CONSTRAINT promised_inbound_status_check
    CHECK (status IN ('waiting', 'arrived', 'reminded', 'closed', 'cancelled')),
  CONSTRAINT promised_inbound_kind_check
    CHECK (expect_kind IN ('docs', 'request', 'email', 'other'))
);

COMMENT ON TABLE promised_inbound IS
  'Обещания клиента «пришлю письмо/ТЗ/запрос». Контроль через 24 ч: пришло или напомнить.';
COMMENT ON COLUMN promised_inbound.due_at IS
  'Когда проверять. По умолчанию +24 ч от звонка.';
COMMENT ON COLUMN promised_inbound.status IS
  'waiting = ждём; arrived = пришло; reminded = напомнили; closed = закрыто вручную.';

-- Один звонок — одно обещание. Повторный разбор не должен плодить дубли.
CREATE UNIQUE INDEX IF NOT EXISTS promised_inbound_call_uniq
  ON promised_inbound (call_id) WHERE call_id IS NOT NULL AND status <> 'cancelled';

-- Планировщик ищет по сроку; карточка — по владельцу.
CREATE INDEX IF NOT EXISTS promised_inbound_due_idx
  ON promised_inbound (due_at) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS promised_inbound_owner_idx
  ON promised_inbound (owner_user_id);
CREATE INDEX IF NOT EXISTS promised_inbound_pt_idx
  ON promised_inbound (pre_tender_id);

-- НАСТРОЙКА СРОКА. Число часов до проверки — в settings, чтобы можно было
-- менять без деплоя (по умолчанию 24). Колонка называется value_json —
-- см. V001, таблица settings (key, value_json, updated_at).
INSERT INTO settings (key, value_json, updated_at)
VALUES ('promised_inbound_hours', '24', NOW())
ON CONFLICT (key) DO NOTHING;
