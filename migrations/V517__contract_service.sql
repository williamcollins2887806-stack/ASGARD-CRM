-- V517: услуга договора + фильтр по услуге в реестре (25.11.2026)
--
-- ЗАЧЕМ. Заказчик: «нужно для покупателей добавить поле — что за услуга:
-- чистка, АВО, мойка, сварка, 20-30 услуг + иное с ручным вводом, чтобы
-- в реестре можно было включить фильтр "все договоры на АВО"».
--
-- ПОЧЕМУ ДВЕ КОЛОНКИ, а не одна.
-- `service` — код из справочника (avo, cleaning, welding …). По нему
--   строится фильтр, поэтому он машинный и стабильный.
-- `service_custom` — текст, когда выбран вариант «Иное». Хранить «Иное»
--   в `service` нельзя: тогда фильтр «все на АВО» перестанет быть точным,
--   а по «Иное» нечего показать в колонке.
-- Если выбрана услуга из списка — service_custom пустой. Если «Иное» —
--   service = 'other', service_custom заполнен.
--
-- Индекс — потому что фильтр по услуге основной сценарий заказчика.
-- Идемпотентно (IF NOT EXISTS).

BEGIN;

ALTER TABLE contracts ADD COLUMN IF NOT EXISTS service text;
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS service_custom text;

COMMENT ON COLUMN contracts.service IS
  'Код услуги из справочника (avo, cleaning, welding …). NULL — не указана.';
COMMENT ON COLUMN contracts.service_custom IS
  'Ручной ввод, когда service = ''other'' (своя услуга, которой нет в справочнике).';

CREATE INDEX IF NOT EXISTS idx_contracts_service ON contracts (service);

-- Задним числом ничего не заполняем: угадывать услугу по названию договора
-- нельзя — лучше пусто, чем неверная метка в фильтре.

COMMIT;
