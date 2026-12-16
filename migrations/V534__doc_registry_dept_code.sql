-- V534: отдел для офисных расходов (ЭДО, лицензии, связь, канцелярия).
--
-- Причина (Хосе Вилявисенсио-Мятов, 30.11.2026): «Я лицензию брал на Крипто-Про,
-- а к какому объекту привязать — не знаю, конкретного объекта нет, это всё для
-- работы с ЭДО». При выборе «Офис» объект бессмысленен, но и пустое поле
-- некрасиво: расход должен к чему-то относиться.
--
-- Решение: собственный справочник отделов. Хранится в doc_registry.dept_code,
-- значения — латиницей (стабильный ключ), подписи — в константе фронта.
-- Объект (work_id) при выборе «Офис» НЕ заполняется вообще.

ALTER TABLE doc_registry
  ADD COLUMN IF NOT EXISTS dept_code text;

COMMENT ON COLUMN doc_registry.dept_code IS
  'Отдел-получатель для офисных расходов (office/chancery/tender/pdo/pto/directorate/it/hr/buh/other). Только для spend_kind в (office, other); для работ — null.';

-- Индекс под фильтр «расходы отдела» — их будут смотреть по отделам.
CREATE INDEX IF NOT EXISTS idx_doc_registry_dept
  ON doc_registry (dept_code)
  WHERE dept_code IS NOT NULL;

-- Контроль допустимых значений: мусор в отчётность попадать не должен.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_doc_registry_dept_code'
  ) THEN
    ALTER TABLE doc_registry
      ADD CONSTRAINT chk_doc_registry_dept_code
      CHECK (dept_code IS NULL OR dept_code IN (
        'office', 'chancery', 'tender', 'pdo', 'pto',
        'directorate', 'it', 'hr', 'buh', 'other'
      ));
  END IF;
END $$;

-- Запись в журнал. Колонки таблицы `migrations`:
-- id, name, executed_at, checksum, git_commit, applied_by, source, note.
INSERT INTO migrations (name, executed_at, applied_by, source, note)
SELECT 'V534__doc_registry_dept_code', NOW(), 'asgard', 'manual',
       'dept_code для офисных расходов (отдел вместо объекта). Хосе 30.11.2026: лицензия Крипто-Про без объекта.'
WHERE NOT EXISTS (
  SELECT 1 FROM migrations WHERE name = 'V534__doc_registry_dept_code'
);
