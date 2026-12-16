-- V558: план поступлений по работе (этапы РП / Рук ТО → график директора).

CREATE TABLE IF NOT EXISTS work_receipt_plans (
  id              SERIAL PRIMARY KEY,
  work_id         INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  seq             INTEGER NOT NULL DEFAULT 1,
  title           TEXT NOT NULL DEFAULT '',
  amount          NUMERIC(15, 2) NOT NULL DEFAULT 0,
  due_date        DATE,
  anchor_note     TEXT,
  linked_act_id   INTEGER REFERENCES acts(id) ON DELETE SET NULL,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_work_receipt_plans_work_seq
  ON work_receipt_plans (work_id, seq);

CREATE INDEX IF NOT EXISTS idx_work_receipt_plans_due
  ON work_receipt_plans (due_date)
  WHERE is_active = TRUE AND due_date IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_work_receipt_plans_linked_act
  ON work_receipt_plans (linked_act_id)
  WHERE linked_act_id IS NOT NULL;

COMMENT ON TABLE work_receipt_plans IS
  'Плановые этапы поступлений по работе: сумма+срок. На графике директора — confidence=planned, пока нет акта.';
COMMENT ON COLUMN work_receipt_plans.amount IS
  'Ожидаемая сумма поступления с НДС (как в графике актов).';
COMMENT ON COLUMN work_receipt_plans.due_date IS
  'Плановый срок оплаты (когда ждать деньги).';
COMMENT ON COLUMN work_receipt_plans.linked_act_id IS
  'Акт, закрывший этап — план скрывается дедупом в inflow-schedule.';

INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V558__work_receipt_plans', NOW(), 'asgard', 'manual',
  'Таблица work_receipt_plans: этапы поступлений РП/Рук ТО для графика директора'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V558__work_receipt_plans'
);
