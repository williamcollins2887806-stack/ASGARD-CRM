-- V506: запросы документации заказчику по тендеру.
--
-- Зачем таблица, а не только лог: РП должен видеть, что он уже просил и когда,
-- иначе он пишет один и тот же запрос второй раз через неделю. В карточке
-- запроса список прошлых писем — часть формы, а не отчёт.
--
-- Письмо уходит через crm-mailer.sendCrmEmail (личный ящик РП → общий ящик CRM),
-- поэтому здесь храним то, что нужно для истории и разбора ошибок: кому, тема,
-- тело, вложения, message_id, статус.

CREATE TABLE IF NOT EXISTS tender_doc_requests (
  id SERIAL PRIMARY KEY,
  tender_id INTEGER NOT NULL REFERENCES tenders(id) ON DELETE CASCADE,
  sent_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  to_emails TEXT[] NOT NULL,
  cc_emails TEXT[] DEFAULT '{}'::text[],
  subject VARCHAR(500) NOT NULL,
  body TEXT,
  attachments_json JSONB DEFAULT '[]'::jsonb,
  message_id TEXT,
  sender_email VARCHAR(255),
  status VARCHAR(20) NOT NULL DEFAULT 'sent',
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Список прошлых запросов в карточке: «этот тендер, свежие сверху».
CREATE INDEX IF NOT EXISTS idx_tdr_tender_created
  ON tender_doc_requests (tender_id, created_at DESC);

-- Статус ограничен тремя значениями: письмо ушло, не ушло, ушло частично
-- (часть адресов SMTP отклонил). Свободный текст здесь бесполезен — по нему
-- нельзя ответить «было ли отправлено».
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tender_doc_requests_status_chk'
  ) THEN
    ALTER TABLE tender_doc_requests
      ADD CONSTRAINT tender_doc_requests_status_chk
      CHECK (status IN ('sent', 'error', 'partial'));
  END IF;
END $$;

COMMENT ON TABLE tender_doc_requests IS
  'Запросы документации заказчику по тендеру (письмо с формы анализа РП)';
COMMENT ON COLUMN tender_doc_requests.attachments_json IS
  'Массив {name, size, document_id} — файлы уже загружены через /api/files/upload';
COMMENT ON COLUMN tender_doc_requests.error IS
  'Текст ошибки отправки; NULL при status=sent';
