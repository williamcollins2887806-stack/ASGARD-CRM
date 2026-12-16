-- V500: контур истребования закрывающих документов.
--
-- ЗАДАЧА (заказчик 17.11.2026): «у нас 259 счетов без закрывающих». Нужен
-- ручной контур: человек выбирает счета в модалке и запускает переписку,
-- дальше три этапа — письмо с почты, официальное письмо на бланке, претензия.
--
-- ЖЁСТКИЕ ПРАВИЛА (из постановки):
--   • НИЧЕГО не отправляется автоматически. Планировщик только напоминает.
--   • Этап запускается человеком, у этапа свой срок и своя корреспонденция.
--   • Ответ контрагента без документов НЕ закрывает запрос, а даёт баннер.
--
-- Связи:
--   closing_requests.doc_ids  → массив doc_registry.id (счета этого запроса);
--   doc_registry.closing_request_id → последний активный запрос по счёту;
--   correspondence.sent_at / number → этап 2-3 на бланке;
--   doc_email_intake.email_id → ответ, который разобрал intake.
--
-- Идемпотентна.

CREATE TABLE IF NOT EXISTS closing_requests (
  id                SERIAL PRIMARY KEY,

  -- Кому пишем. ИНН — ключ группировки: одно юрлицо = один запрос, даже если
  -- в счетах оно записано по-разному (V499: counterparty_aliases).
  counterparty_inn  VARCHAR(12),
  supplier_id       INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  counterparty_name TEXT NOT NULL,          -- канон на момент отправки (снимок)

  stage             SMALLINT NOT NULL DEFAULT 1 CHECK (stage BETWEEN 1 AND 3),
  status            VARCHAR(16) NOT NULL DEFAULT 'sent',
    -- sent | replied | fulfilled | expired | cancelled
  channel           VARCHAR(16) NOT NULL DEFAULT 'email',   -- email | letter
  is_test           BOOLEAN NOT NULL DEFAULT FALSE,

  doc_ids           JSONB NOT NULL DEFAULT '[]'::jsonb,     -- [doc_registry.id]
  doc_count         INTEGER NOT NULL DEFAULT 0,
  amount_total      NUMERIC(14,2),

  email_to          TEXT,
  email_cc          TEXT,
  contact_person    TEXT,
  email_subject     TEXT,
  email_message_id  TEXT,                    -- Message-ID отправленного письма
  thread_key        TEXT,                    -- для склейки ответов

  letter_doc_id     INTEGER,                 -- doc_registry исходящего письма (этап 2-3)
  correspondence_id INTEGER,                 -- correspondence этой отправки

  sent_at           TIMESTAMPTZ,
  due_at            TIMESTAMPTZ,             -- когда напомнить про следующий этап
  replied_at        TIMESTAMPTZ,
  fulfilled_at      TIMESTAMPTZ,

  -- Кто запустил. Не «система» — живой человек нажал «Отправить».
  started_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  note              TEXT,

  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_closing_requests_open
  ON closing_requests (status, due_at) WHERE status IN ('sent', 'replied');

CREATE INDEX IF NOT EXISTS idx_closing_requests_inn
  ON closing_requests (counterparty_inn, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_closing_requests_supplier
  ON closing_requests (supplier_id, created_at DESC);

COMMENT ON TABLE closing_requests IS
  'V500: запрос закрывающих документов. Создаётся ТОЛЬКО человеком, автоотправки нет.';

-- Ответы контрагента. Один запрос может получить несколько ответов.
CREATE TABLE IF NOT EXISTS closing_request_replies (
  id            SERIAL PRIMARY KEY,
  request_id    INTEGER NOT NULL REFERENCES closing_requests(id) ON DELETE CASCADE,

  kind          VARCHAR(16) NOT NULL DEFAULT 'other',
    -- docs (приложили закрывающие) | promise | question | refusal | autoreply | other
  summary       TEXT,                        -- 1-2 строки для баннера в реестре
  action_needed TEXT,                        -- что сделать ответственному
  body_excerpt  TEXT,                        -- первые символы письма, для контекста

  email_id      INTEGER,                     -- doc_email_intake.email_id
  doc_id        INTEGER,                     -- приложенный закрывающий, если разобрали
  from_email    TEXT,

  ai_model      VARCHAR(64),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_closing_replies_request
  ON closing_request_replies (request_id, created_at DESC);

COMMENT ON TABLE closing_request_replies IS
  'V500: ответы по запросу закрывающих. summary показывается баннером под счётом.';

-- Поля в реестре: активный запрос и сводка последнего ответа.
ALTER TABLE doc_registry ADD COLUMN IF NOT EXISTS closing_request_id INTEGER;
ALTER TABLE doc_registry ADD COLUMN IF NOT EXISTS closing_reply_summary TEXT;
ALTER TABLE doc_registry ADD COLUMN IF NOT EXISTS closing_reply_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_registry_closing_request
  ON doc_registry (closing_request_id) WHERE closing_request_id IS NOT NULL;

COMMENT ON COLUMN doc_registry.closing_request_id IS
  'V500: последний активный запрос закрывающих по этому счёту.';
COMMENT ON COLUMN doc_registry.closing_reply_summary IS
  'V500: 1-2 строки ответа контрагента для баннера. NULL = ответа нет.';

-- Отметка «по этому счёту уже просили недавно» — не чаще одного раза в 7 дней.
CREATE INDEX IF NOT EXISTS idx_registry_sf_requested
  ON doc_registry (sf_requested_at) WHERE sf_requested_at IS NOT NULL;
