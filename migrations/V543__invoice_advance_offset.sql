-- V543: зачёт аванса в исходящем счёте.
--
-- Канон: amount = работы без НДС (Σ позиций);
-- advance_ex_vat вычитается из amount → НДС и «к оплате» только на остаток.
--
-- items_json / vat_amount на проде уже есть (проверено 03.12.2026) —
-- IF NOT EXISTS на случай дырявого журнала/клона.

ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS items_json JSONB,
  ADD COLUMN IF NOT EXISTS vat_amount NUMERIC(15, 2);

ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS advance_mode VARCHAR(16) NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS advance_input NUMERIC(15, 2),
  ADD COLUMN IF NOT EXISTS advance_ex_vat NUMERIC(15, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS advance_invoice_id INTEGER,
  ADD COLUMN IF NOT EXISTS advance_label TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'invoices_advance_invoice_id_fkey'
  ) THEN
    ALTER TABLE invoices
      ADD CONSTRAINT invoices_advance_invoice_id_fkey
      FOREIGN KEY (advance_invoice_id) REFERENCES invoices(id) ON DELETE SET NULL;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'invoices_advance_mode_check'
  ) THEN
    ALTER TABLE invoices
      ADD CONSTRAINT invoices_advance_mode_check
      CHECK (advance_mode IN ('none', 'ex_vat', 'inc_vat', 'invoice'));
  END IF;
END $$;

COMMENT ON COLUMN invoices.advance_mode IS
  'none|ex_vat|inc_vat|invoice — как введён аванс к зачёту';
COMMENT ON COLUMN invoices.advance_input IS
  'Сырой ввод пользователя (без НДС или с НДС); для invoice может быть NULL';
COMMENT ON COLUMN invoices.advance_ex_vat IS
  'Канон: аванс без НДС, сервер пересчитывает; вычитается из amount';
COMMENT ON COLUMN invoices.advance_invoice_id IS
  'Исходящий счёт-аванс, из которого взята сумма зачёта';
COMMENT ON COLUMN invoices.advance_label IS
  'Подпись строки зачёта на бланке';
