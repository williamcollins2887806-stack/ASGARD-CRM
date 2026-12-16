-- down V558
DROP INDEX IF EXISTS idx_work_receipt_plans_linked_act;
DROP INDEX IF EXISTS idx_work_receipt_plans_due;
DROP INDEX IF EXISTS idx_work_receipt_plans_work_seq;
DROP TABLE IF EXISTS work_receipt_plans;
DELETE FROM migrations WHERE name = 'V558__work_receipt_plans';
