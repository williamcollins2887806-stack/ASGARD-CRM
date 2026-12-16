-- V516: чистка реестра договоров после дефектов автогенерации (25.11.2026)
--
-- ЧТО ЛЕЧИМ (заказчик: «что это за договор такой странный, как будто баг»):
--
-- 1. Договоры «на самих себя». `ensureContractFromDocument` брал ИЗ ТЕКСТА
--    первый 10-значный номер, а в шапке счёта/договора напечатан наш
--    собственный ИНН (7736244785). В результате в реестре появились строки,
--    где контрагент — ООО «Асгард-Сервис» (id 193, 234). Такие строки не
--    договоры с поставщиком: это счёт, выставленный нам. Контрагента
--    обнуляем и помечаем на вычитку — удалять нельзя, к строке могут быть
--    привязаны счета (у #234 привязан счёт #2315).
--
-- 2. Мусорный номер: склейка двух договоров через «;»
--    («КР320п26 от 04.05.2026; 12.03/1339 от 12.03.2025»). Такого договора
--    не существует. Оставляем первый номер — тот, что был в документе
--    реально; исходное значение сохраняем в comment, чтобы не потерять.
--
-- 3. Хвостовая точка в номере («УТ-2522.») — снимаем.
--
-- Идемпотентно: повторный прогон ничего не меняет.

BEGIN;

-- ── 1. Контрагент = наша организация ────────────────────────────────────────
-- ИНН нашей компании берём из настроек, с фолбэком на известный.
DO $$
DECLARE
  own_inn text := '7736244785';
BEGIN
  BEGIN
    SELECT regexp_replace(COALESCE((value_json::jsonb)->>'inn', ''), '\D', '', 'g')
      INTO own_inn
      FROM settings WHERE key = 'company_profile' LIMIT 1;
  EXCEPTION WHEN OTHERS THEN
    own_inn := '7736244785';
  END;
  IF own_inn IS NULL OR own_inn = '' THEN own_inn := '7736244785'; END IF;

UPDATE contracts k
   SET comment = COALESCE(k.comment || E'\n', '')
                 || '[V516] Контрагент был указан как наша собственная организация (ИНН '
                 || own_inn || '). Автогенерация взяла ИНН из шапки документа. '
                 || 'Требуется указать настоящего контрагента.',
       customer_inn = NULL,
       updated_at = NOW()
   WHERE regexp_replace(COALESCE(customer_inn, ''), '\D', '', 'g') = own_inn
     AND comment NOT LIKE '%наша собственная организация%';
END $$;

-- ── 2. Склейка двух договоров в одном номере ────────────────────────────────
-- ВАЖНО: условие не должно опираться на маркер [V516] в comment — шаг 1 мог
-- его уже добавить (у склеенных номеров контрагент тоже был наш). Условие
-- «в номере есть ;» само по себе идемпотентно: после чистки оно ложно.
--
-- Безопасность: если договор с «первой частью» номера УЖЕ существует, номер
-- не трогаем — иначе получим два договора с одинаковым номером и разными
-- суммами, и бухгалтерия не поймёт, какой из них настоящий. Такие строки
-- только помечаем на вычитку.
--
-- ВАЖНО: «первая часть» считается ПОЛНОСТЬЮ очищенной — с отсечением хвоста
-- «от <дата>». Иначе «КР320п26 от 04.05.2026; 12.03/1339 от …» давал
-- short_number «КР320п26 от 04.05.2026», проверка совпадения с существующим
-- «КР320п26» не срабатывала, и после двух шагов чистики номер всё равно
-- становился дублем.
WITH cut AS (
  SELECT id,
         btrim(regexp_replace(btrim(split_part(number, ';', 1)), '\s+от\s+.*$', '', 'i')) AS short_number
    FROM contracts
   WHERE number LIKE '%;%'
),
collision AS (
  SELECT c.id
    FROM cut c
    JOIN contracts other
      ON other.id <> c.id
     AND regexp_replace(COALESCE(other.number, ''), '[^a-zA-Z0-9а-яА-ЯёЁ/\-]', '', 'g')
       = regexp_replace(c.short_number, '[^a-zA-Z0-9а-яА-ЯёЁ/\-]', '', 'g')
)
UPDATE contracts k
   SET comment = COALESCE(k.comment || E'\n', '')
                 || '[V516] Номер содержит два договора: «' || k.number
                 || '». Автогенерация склеила два разных документа. '
                 || 'Номер НЕ обрезан, потому что такой же уже занят другим договором. '
                 || 'Нужно разделить вручную и проверить привязку счетов.',
       updated_at = NOW()
  FROM collision
 WHERE k.id = collision.id
   AND k.comment NOT LIKE '%Номер содержит два договора%';

UPDATE contracts k
   SET comment = COALESCE(k.comment || E'\n', '')
                 || '[V516] Номер был склеен из двух договоров: «' || k.number
                 || '». Оставлен первый. Проверьте привязку счетов.',
       number = btrim(regexp_replace(btrim(split_part(k.number, ';', 1)), '\s+от\s+.*$', '', 'i')),
       updated_at = NOW()
 WHERE k.number LIKE '%;%'
   AND NOT EXISTS (
     SELECT 1 FROM contracts other
      WHERE other.id <> k.id
        AND regexp_replace(COALESCE(other.number, ''), '[^a-zA-Z0-9а-яА-ЯёЁ/\-]', '', 'g')
          = regexp_replace(
              btrim(regexp_replace(btrim(split_part(k.number, ';', 1)), '\s+от\s+.*$', '', 'i')),
              '[^a-zA-Z0-9а-яА-ЯёЁ/\-]', '', 'g')
   );

-- После отсечения по «;» в номере остался хвост «от <дата>» — снимаем и его.
UPDATE contracts
   SET number = btrim(regexp_replace(number, '\s+от\s+.*$', '', 'i')),
       updated_at = NOW()
 WHERE number ~* '\s+от\s+'
   AND number NOT LIKE '%;%';

-- ── 3. Хвостовая пунктуация в номере ────────────────────────────────────────
UPDATE contracts
   SET number = btrim(regexp_replace(number, '[»,;.:\-\s]+$', '', 'g')),
       updated_at = NOW()
 WHERE number ~ '[»,;.:\-\s]$'
   AND length(btrim(regexp_replace(number, '[»,;.:\-\s]+$', '', 'g'))) >= 1;

-- ── 4. Нормализация типа: 'supply' → 'supplier' ─────────────────────────────
-- В списке типов такого кода нет, в реестре он выводился сырым «supply».
UPDATE contracts SET type = 'supplier', updated_at = NOW()
 WHERE type = 'supply';
UPDATE contracts SET type = 'purchase', updated_at = NOW()
 WHERE type = 'purchase';

COMMIT;
