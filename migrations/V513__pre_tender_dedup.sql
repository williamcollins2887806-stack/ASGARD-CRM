-- V512: единый поиск дубля заявки (функции нормализации + резолвер).
--
-- ПРОБЛЕМА (23.11.2026). Заявки создаются в ШЕСТИ местах:
--   src/services/call-analyzer.js         — из звонка     (дедуп был)
--   src/services/pre-tender-service.js    — из письма      (дедуп был)
--   src/routes/pre_tenders.js             — ручное создание (дедупа НЕ было)
--   src/routes/personal-kanban.js         — из канбана      (дедупа НЕ было)
--   src/routes/inbox_applications_ai.js   — из входящей     (дедупа НЕ было)
--   src/routes/integrations.js            — из площадок     (дедупа НЕ было)
--
-- Дедупликация стояла в двух местах из шести. Итог: клиент звонит, потом
-- пишет письмо — и живут две заявки. Живой пример: #1024 (звонок 20.11)
-- и #1027 (письмо 23.11) по «Нижегородскому автокомпоненту».
--
-- ПОЧЕМУ НЕ ТРИГГЕР. Первый вариант был BEFORE INSERT trigger, который
-- отменял вставку через RETURN NULL. Так делать нельзя: все шесть мест
-- читают RETURNING id и упали бы на `ins.rows[0].id` (undefined).
-- Поэтому логика вынесена в SQL-функции, а вызывающий код спрашивает
-- find_duplicate_pre_tender() ПЕРЕД вставкой и решает сам.
--
-- ПОЧЕМУ НЕ UNIQUE-ИНДЕКС. Телефон из письма часто пустой, а NULL в
-- UNIQUE не конфликтует — дубли прошли бы. Сравнение идёт по последним
-- 10 цифрам и по корню названия, индекс так не умеет.

-- ── Нормализация названия ────────────────────────────────────────────
-- «ООО «Хартия»» → «хартия», «АО Стройтрансгаз» → «стройтрансгаз».
CREATE OR REPLACE FUNCTION norm_company_name(raw TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT NULLIF(
    TRIM(
      REGEXP_REPLACE(
        REGEXP_REPLACE(
          LOWER(COALESCE(raw, '')),
          '(общество с ограниченной ответственностью|ооо|оао|зао|пао|ао|ип|филиал)', ' ', 'gi'
        ),
        '[^а-яёa-z0-9]+', ' ', 'g'
      )
    ),
    ''
  );
$$;

COMMENT ON FUNCTION norm_company_name(TEXT) IS
  'Нормализация названия компании: убирает ОПФ, кавычки и знаки препинания.';

-- ── Нормализация телефона ────────────────────────────────────────────
-- Независимо от формата (+7 (937) 142-05-52 / 79371420552) — 10 цифр.
CREATE OR REPLACE FUNCTION norm_phone10(raw TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT NULLIF(RIGHT(REGEXP_REPLACE(COALESCE(raw, ''), '\D', '', 'g'), 10), '');
$$;

COMMENT ON FUNCTION norm_phone10(TEXT) IS
  'Последние 10 цифр телефона — ключ сравнения независимо от формата.';

-- ── Сравнение названий по значимым словам ────────────────────────────
-- Возвращает true, если все значимые слова короткого названия есть в
-- длинном. Слова сравниваются по первым 8 символам, чтобы «автокомпонент»
-- и «автокомпоненты» совпали, а «водоканал» и «автокомпонент» — нет.
--
-- ПОЧЕМУ НЕ «самое длинное слово». Первая версия брала одно самое длинное
-- слово и искала по нему LIKE. Тест это поймал: у «Нижегородский
-- автокомпонент» два слова по 13 символов, сортировка недетерминирована,
-- и функция выбрала «нижегородский» → «нижегоро». После этого
-- «Нижегородский водоканал» склеивался с «Нижегородским автокомпонентом»
-- как один клиент. Склейка РАЗНЫХ клиентов хуже дубля: данные одного
-- уходят в карточку другого.
CREATE OR REPLACE FUNCTION company_names_match(a TEXT, b TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  wa TEXT[];
  wb TEXT[];
  short_side TEXT[];
  long_side TEXT[];
  part TEXT;
BEGIN
  wa := ARRAY(
    SELECT LEFT(word, 8)
      FROM unnest(string_to_array(norm_company_name(a), ' ')) AS word
     WHERE length(word) >= 5
     ORDER BY word
  );
  wb := ARRAY(
    SELECT LEFT(word, 8)
      FROM unnest(string_to_array(norm_company_name(b), ' ')) AS word
     WHERE length(word) >= 5
     ORDER BY word
  );

  IF COALESCE(array_length(wa, 1), 0) = 0 OR COALESCE(array_length(wb, 1), 0) = 0 THEN
    RETURN FALSE;
  END IF;

  IF array_length(wa, 1) <= array_length(wb, 1) THEN
    short_side := wa; long_side := wb;
  ELSE
    short_side := wb; long_side := wa;
  END IF;

  FOREACH part IN ARRAY short_side LOOP
    IF NOT (part = ANY (long_side)) THEN
      RETURN FALSE;
    END IF;
  END LOOP;

  RETURN TRUE;
END;
$$;

COMMENT ON FUNCTION company_names_match(TEXT, TEXT) IS
  'Совпадение названий по значимым словам: все слова короткого имени должны быть в длинном.';

-- ── Поиск открытой заявки того же клиента ────────────────────────────
-- Возвращает id найденной заявки или NULL.
--
-- Порядок признаков — от самого надёжного к самому мягкому:
--   1. ИНН (уникален для юрлица)
--   2. Телефон по 10 цифрам
--   3. Точное название после нормализации
--   4. Корень названия (первые 8 символов самого длинного слова):
--      «автокомпонент» находит «Нижегородский автокомпонент» и
--      «Автокомпоненты Поволжья»
--   5. Почта (только полноценный адрес)
CREATE OR REPLACE FUNCTION find_duplicate_pre_tender(
  p_phone TEXT,
  p_inn   TEXT,
  p_name  TEXT,
  p_email TEXT DEFAULT NULL,
  p_days  INT  DEFAULT 30
)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_phone TEXT := norm_phone10(p_phone);
  v_name  TEXT := norm_company_name(p_name);
  v_inn   TEXT := NULLIF(TRIM(COALESCE(p_inn, '')), '');
  v_email TEXT := NULLIF(LOWER(TRIM(COALESCE(p_email, ''))), '');
  v_id    INTEGER;
BEGIN
  -- Точные ключи: ИНН, телефон, почта, полное название.
  -- Их достаточно для 95 % случаев и они не дают ложных склеек.
  SELECT pt.id INTO v_id
    FROM pre_tender_requests pt
   WHERE COALESCE(pt.status, '') NOT IN ('rejected', 'expired')
     AND pt.created_tender_id IS NULL
     AND pt.created_at >= NOW() - (p_days || ' days')::interval
     AND (
       (v_inn IS NOT NULL
        AND TRIM(COALESCE(pt.customer_inn, '')) = v_inn)
       OR (v_phone IS NOT NULL
           AND norm_phone10(pt.contact_phone) = v_phone)
       OR (v_name IS NOT NULL
           AND norm_company_name(pt.customer_name) = v_name)
       OR (v_email IS NOT NULL
           AND LENGTH(v_email) >= 6
           AND LOWER(TRIM(COALESCE(pt.customer_email, ''))) = v_email)
     )
   ORDER BY pt.created_at ASC
   LIMIT 1;

  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  -- Нечёткое сравнение названий: «Нижегородский автокомпонент» ~
  -- «Нижегородские Автокомпоненты». Выполняется только если точные
  -- ключи не сработали — так лишние склейки не возникают.
  IF v_name IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT pt.id INTO v_id
    FROM pre_tender_requests pt
   WHERE COALESCE(pt.status, '') NOT IN ('rejected', 'expired')
     AND pt.created_tender_id IS NULL
     AND pt.created_at >= NOW() - (p_days || ' days')::interval
     AND company_names_match(pt.customer_name, p_name)
   ORDER BY pt.created_at ASC
   LIMIT 1;

  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION find_duplicate_pre_tender(TEXT, TEXT, TEXT, TEXT, INT) IS
  'Ищет открытую заявку того же клиента за N дней: ИНН, телефон, название, корень, почта.';

-- Индексы под поиск: без них на 1000+ заявок скан станет заметным.
CREATE INDEX IF NOT EXISTS idx_pt_dedup_phone
  ON pre_tender_requests (norm_phone10(contact_phone));
CREATE INDEX IF NOT EXISTS idx_pt_dedup_name
  ON pre_tender_requests (norm_company_name(customer_name));
