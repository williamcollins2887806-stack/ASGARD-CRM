-- V547 down: откат комментария инициатора бухгалтерии.
-- Платёжка (V540) не затрагивается — она остаётся источником истины.

DROP INDEX IF EXISTS ix_pi_buh_note_unread;

ALTER TABLE payment_invoices
  DROP COLUMN IF EXISTS initiator_buh_note,
  DROP COLUMN IF EXISTS initiator_buh_note_at,
  DROP COLUMN IF EXISTS initiator_buh_note_by,
  DROP COLUMN IF EXISTS initiator_buh_note_read_at,
  DROP COLUMN IF EXISTS initiator_buh_note_reply;
