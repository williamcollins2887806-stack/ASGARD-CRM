-- V564: след предыдущего согласования у счёта — чтобы директор видел «переделку».
--
-- Заказчик 14.12.2026: «счёт на 106300 нужно заново отправить на согласование.
-- Проверить, будет ли видно директором, что его уже согласовывали ранее, что
-- это переделка».
--
-- Как было. Переподача счёта (approvalService.resubmit) обнуляла
-- dir_approved_by / dir_approved_at / dir_comment. Директор получал тот же
-- счёт как новый: ни даты, ни автора прошлого согласования, ни причины
-- возврата. Факт «это уже согласовывали и вернули» существовал только в
-- approval_comments, куда UI директора не ходит.
--
-- Почему отдельные колонки, а не чтение истории. `approve` в
-- approval_comments пишет не каждый путь согласования (согласование из
-- карточки идёт через payment-invoices и комментарий не создаёт), поэтому
-- история там дырявая. Колонки же заполняет сама переподача в момент, когда
-- она стирает прежнее решение, — источник и копия не могут разойтись.
--
-- Семантика: prev_* — последнее решение ДО текущей переподачи. Пишется только
-- если было что терять; повторная переподача перезаписывает prev_* самым
-- свежим решением, а не первым.

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS prev_dir_approved_by integer,
  ADD COLUMN IF NOT EXISTS prev_dir_approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS prev_dir_comment     text,
  ADD COLUMN IF NOT EXISTS prev_return_comment  text,
  ADD COLUMN IF NOT EXISTS prev_return_by       integer,
  ADD COLUMN IF NOT EXISTS prev_return_at       timestamptz,
  ADD COLUMN IF NOT EXISTS resubmit_count       integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_resubmit_at     timestamptz,
  ADD COLUMN IF NOT EXISTS last_resubmit_by     integer;

COMMENT ON COLUMN payment_invoices.prev_dir_approved_by IS
  'Кто согласовал счёт в прошлый раз (до последней переподачи).';
COMMENT ON COLUMN payment_invoices.prev_dir_approved_at IS
  'Когда счёт согласовали в прошлый раз. Вместе с prev_dir_approved_by — признак «переделка».';
COMMENT ON COLUMN payment_invoices.prev_dir_comment IS
  'Записка директора при прошлом согласовании (dir_comment на тот момент).';
COMMENT ON COLUMN payment_invoices.prev_return_comment IS
  'Причина, по которой счёт вернули на доработку (комментарий бухгалтерии/директора).';
COMMENT ON COLUMN payment_invoices.resubmit_count IS
  'Сколько раз счёт переподавали после возврата. 0 = подан впервые.';

CREATE INDEX IF NOT EXISTS idx_pi_resubmit_count
  ON payment_invoices (resubmit_count) WHERE resubmit_count > 0;

-- Backfill: уже существующие возвращённые счета, у которых в истории есть
-- хотя бы одна переподача, — ставим счётчик, чтобы бейдж не врал «первая
-- подача» на счёте, который уже гоняли по кругу.
UPDATE payment_invoices pi
   SET resubmit_count = c.n,
       last_resubmit_at = c.last_at
  FROM (
    SELECT entity_id, count(*)::int AS n, max(created_at) AS last_at
      FROM approval_comments
     WHERE entity_type = 'payment_invoices' AND action = 'resubmit'
     GROUP BY entity_id
  ) c
 WHERE pi.id = c.entity_id
   AND pi.resubmit_count = 0;

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V564__payment_invoice_prev_approval', NOW(), 'asgard', 'manual',
  'prev_dir_approved_* / prev_return_* / resubmit_count: директор видит переделку'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V564__payment_invoice_prev_approval'
);
