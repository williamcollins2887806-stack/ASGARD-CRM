-- V557: черновики пакетного импорта исходящих актов/счетов из ЭДО/1С (PDF/Word/Excel/XML).
-- Паттерн как у payment_invoices draft → recognize → preview → apply, но целевые таблицы — acts/invoices.

CREATE TABLE IF NOT EXISTS act_import_drafts (
  id              SERIAL PRIMARY KEY,
  batch_id        UUID NOT NULL,
  user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  file_name       TEXT NOT NULL,
  file_path       TEXT NOT NULL,
  file_sha256     TEXT,
  mime            TEXT,
  status          TEXT NOT NULL DEFAULT 'uploaded'
                  CHECK (status IN ('uploaded','recognizing','ready','error','applied','discarded')),
  doc_kind        TEXT NOT NULL DEFAULT 'act'
                  CHECK (doc_kind IN ('act','invoice','upd','unknown')),
  extracted       JSONB NOT NULL DEFAULT '{}'::jsonb,
  edited          JSONB NOT NULL DEFAULT '{}'::jsonb,
  text_preview    TEXT,
  error           TEXT,
  act_id          INTEGER REFERENCES acts(id) ON DELETE SET NULL,
  invoice_id      INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_act_import_drafts_batch
  ON act_import_drafts (batch_id);
CREATE INDEX IF NOT EXISTS idx_act_import_drafts_user
  ON act_import_drafts (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_act_import_drafts_status
  ON act_import_drafts (status)
  WHERE status IN ('uploaded','ready','error');

COMMENT ON TABLE act_import_drafts IS
  'Черновики импорта исходящих актов/счетов из файлов ЭДО/1С до подтверждения пользователем';
