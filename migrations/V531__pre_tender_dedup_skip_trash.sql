-- V531: единый поиск дубля больше не возвращает заявки из корзины (D-448).
--
-- ПРОБЛЕМА (26.11.2026). Письмо #5877 (клиент GT-Engineering, мойка
-- теплообменников Carrier) ушло в заявку #1025 «СВЕЗА-ЛЕС». Карточку #1025
-- Путков выбросил в корзину ещё 23.11. Текст клиента попал в мусор, клиенту
-- при этом ушло «Заявка создана».
--
-- Корень: find_duplicate_pre_tender (V513) смотрит только на статус в
-- pre_tender_requests, а перенос в корзину канбана этот статус не меняет.
-- Флаг is_closed не годится как признак: он ставится и при обычном закрытии
-- (approved/done), и по нему отсекалось 14 из 19 живых заявок за 30 дней.
-- Признак именно корзины — current_main_status = 'trash' (колонка введена
-- D-390/V447). Заявка из корзины снова участвует в поиске, если у неё есть
-- ОТКРЫТАЯ карточка — значит РП вернул её в работу.
--
-- Функция используется шестью путями создания заявки через
-- src/services/pre-tender-dedup.js и call-analyzer.js, поэтому правка здесь
-- закрывает все сразу, а не только ветку письма.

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
     -- D-448: не приклеиваем письмо к карточке, лежащей в корзине.
     AND NOT (
       EXISTS (
         SELECT 1 FROM personal_kanban_cards c
          WHERE c.entity_kind = 'pre_tender'
            AND c.entity_id = pt.id
            AND c.current_main_status = 'trash'
       )
       AND NOT EXISTS (
         SELECT 1 FROM personal_kanban_cards c2
          WHERE c2.entity_kind = 'pre_tender'
            AND c2.entity_id = pt.id
            AND c2.is_closed = false
       )
     )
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
     -- D-448: то же правило для нечёткой ветки.
     AND NOT (
       EXISTS (
         SELECT 1 FROM personal_kanban_cards c
          WHERE c.entity_kind = 'pre_tender'
            AND c.entity_id = pt.id
            AND c.current_main_status = 'trash'
       )
       AND NOT EXISTS (
         SELECT 1 FROM personal_kanban_cards c2
          WHERE c2.entity_kind = 'pre_tender'
            AND c2.entity_id = pt.id
            AND c2.is_closed = false
       )
     )
     AND company_names_match(pt.customer_name, p_name)
   ORDER BY pt.created_at ASC
   LIMIT 1;

  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION find_duplicate_pre_tender(TEXT, TEXT, TEXT, TEXT, INT) IS
  'Ищет открытую заявку того же клиента за N дней: ИНН, телефон, название, корень, почта. Карточки в корзине не возвращаются (D-448).';
