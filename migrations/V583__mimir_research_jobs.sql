-- V583 (D-580, WP10): глубокий интернет-ресёрч Мимира по кнопке.
--
-- Задача заказчика: закупщик ведёт таблицу в общей папке (цены, поставщики,
-- контакты). Мимир по кнопке запускает полноценный ресёрч на 20–30 минут
-- (не «2–3 сайта»): закрытые источники (общая папка, OCR, склад, документы,
-- переписка, звонки, CRM) + открытый интернет (web_search_multi + web_fetch,
-- HTML/PDF, реестры, сайты производителей, прайсы, маркетплейсы), фазы
-- план → сбор → верификация → пробелы → синтез, журнал источников и отчёт.
--
-- Идемпотентно.

CREATE TABLE IF NOT EXISTS mimir_research_jobs (
  id               BIGSERIAL PRIMARY KEY,
  conversation_id  BIGINT,
  user_id          INTEGER NOT NULL,
  root_type        TEXT,
  root_id          BIGINT,
  topic            TEXT NOT NULL,
  goal             TEXT,
  questions        JSONB NOT NULL DEFAULT '[]'::jsonb,
  status           TEXT NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued','planning','collecting','verifying','synthesizing','done','partial','error','cancelled','paused')),
  phase            TEXT NOT NULL DEFAULT 'queued',
  progress         INTEGER NOT NULL DEFAULT 0,
  time_budget_sec  INTEGER NOT NULL DEFAULT 1800,
  max_sources      INTEGER NOT NULL DEFAULT 50,
  sources_found    INTEGER NOT NULL DEFAULT 0,
  sources_read     INTEGER NOT NULL DEFAULT 0,
  sources_verified INTEGER NOT NULL DEFAULT 0,
  queries_done     INTEGER NOT NULL DEFAULT 0,
  report_md        TEXT,
  report_summary   TEXT,
  artifacts        JSONB NOT NULL DEFAULT '{}'::jsonb,
  cost_rub         NUMERIC(12,4) NOT NULL DEFAULT 0,
  cancel_requested BOOLEAN NOT NULL DEFAULT false,
  started_at       TIMESTAMPTZ,
  finished_at      TIMESTAMPTZ,
  heartbeat_at     TIMESTAMPTZ,
  error_text       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mimir_research_jobs_user
  ON mimir_research_jobs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mimir_research_jobs_conv
  ON mimir_research_jobs (conversation_id, id);
CREATE INDEX IF NOT EXISTS idx_mimir_research_jobs_active
  ON mimir_research_jobs (status) WHERE status IN ('queued','planning','collecting','verifying','synthesizing','paused');

CREATE TABLE IF NOT EXISTS mimir_web_sources (
  id            BIGSERIAL PRIMARY KEY,
  job_id        BIGINT NOT NULL REFERENCES mimir_research_jobs(id) ON DELETE CASCADE,
  url           TEXT,
  title         TEXT,
  domain        TEXT,
  kind          TEXT NOT NULL DEFAULT 'web'
                CHECK (kind IN ('web','pdf','registry','market','shared_drive','ocr','crm')),
  query         TEXT,
  fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status        TEXT NOT NULL DEFAULT 'ok'
                CHECK (status IN ('ok','blocked','404','paywall','timeout','robots','duplicate','rate_limit','ssrf','unsupported','network','error')),
  chars         INTEGER NOT NULL DEFAULT 0,
  excerpt       TEXT,
  facts         JSONB NOT NULL DEFAULT '[]'::jsonb,
  reliability   TEXT NOT NULL DEFAULT 'secondary' CHECK (reliability IN ('primary','secondary','low')),
  date_seen     TIMESTAMPTZ,
  hash          TEXT,
  used_in_report BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_mimir_web_sources_job
  ON mimir_web_sources (job_id, status);
CREATE INDEX IF NOT EXISTS idx_mimir_web_sources_hash
  ON mimir_web_sources (job_id, hash);

COMMENT ON TABLE mimir_research_jobs IS
  'D-580 (WP10): задания глубокого интернет-ресёрча Мимира (20–30 мин, десятки источников, отчёт).';
COMMENT ON TABLE mimir_web_sources IS
  'D-580 (WP10): журнал источников ресёрча — URL, статус, фрагмент, факты, достоверность.';
