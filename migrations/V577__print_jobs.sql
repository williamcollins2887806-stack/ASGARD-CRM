-- V577: печать из мобильной CRM на офисный принтер (Canon MF750C).
--
-- Что делает: журнал заданий печати. Мобильная кнопка «Распечатать» шлёт
-- POST /api/print с URL существующего файла, сервер забирает файл через
-- fastify.inject() (те же права, что у «Скачать»), приводит к PDF и отправляет
-- в CUPS (очередь CanonMF750C на localhost:631). Здесь — аудит: кто, что,
-- когда, сколько и с каким итогом.
--
-- Настройки принтера лежат в settings (print_default_printer, print_printers),
-- чтобы адрес очереди не был зашит в код: в офисе DHCP может сменить IP.

CREATE TABLE IF NOT EXISTS print_jobs (
  id             BIGSERIAL PRIMARY KEY,
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  printer        TEXT NOT NULL DEFAULT 'CanonMF750C',
  title          TEXT,
  file_name      TEXT,
  source_url     TEXT,
  status         TEXT NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued','printing','done','error','cancelled')),
  cups_job_id    TEXT,
  error_text     TEXT,
  copies         SMALLINT NOT NULL DEFAULT 1 CHECK (copies BETWEEN 1 AND 20),
  duplex         BOOLEAN NOT NULL DEFAULT false,
  pages          INTEGER,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at     TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_print_jobs_user_created
  ON print_jobs (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_print_jobs_status
  ON print_jobs (status) WHERE status IN ('queued','printing');

COMMENT ON TABLE print_jobs IS
  'Задания печати из мобильной CRM на офисный принтер (CUPS-очередь). Воркер: src/services/print-service.js';

INSERT INTO settings (key, value_json) VALUES
  ('print_default_printer', '"CanonMF750C"'),
  ('print_printers', '{"CanonMF750C":{"uri":"ipp://192.168.22.72:631/ipp/print","title":"Canon MF750C"}}')
ON CONFLICT (key) DO NOTHING;
