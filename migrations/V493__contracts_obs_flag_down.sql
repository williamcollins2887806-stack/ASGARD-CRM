-- Откат V493: убрать связь реестра договоров с ОБС.
-- Сами договоры (contracts) не удаляем: это данные.
ALTER TABLE contracts DROP COLUMN IF EXISTS obs_agreement_id;
ALTER TABLE contracts DROP COLUMN IF EXISTS obs_limit;
ALTER TABLE contracts DROP COLUMN IF EXISTS is_obs;
ALTER TABLE contracts DROP COLUMN IF EXISTS is_active;
