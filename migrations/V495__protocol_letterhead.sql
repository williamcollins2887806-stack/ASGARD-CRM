-- V495: протоколы на официальном бланке компании.
--
-- Что меняется и почему:
--   1. У каждого шаблона появляется собственный бланк: наименование документа
--      («ПРОТОКОЛ ПЕРЕГОВОРОВ», «ПРОТОКОЛ ПЛАНЁРКИ»), заголовок повестки и
--      набор полей шапки. До этой миграции все протоколы печатались как
--      «Протокол» без шапки — не как утверждённый бланк.
--   2. Разделы получают role: 'question' печатается как «Вопрос N: …» с блоком
--      «Решили:», ответственным и дедлайном; 'plain' — обычный раздел
--      (статус проекта, риски, впечатление о кандидате).
--   3. Новые шаблоны: техническое совещание у заказчика (приёмка/ПНР) и
--      разбор инцидента (HSE). Заказчик просил «каждый индивидуальный», а
--      утверждённый бланк — это совещание по объекту; без этих двух сценариев
--      сотрудники снова начнут писать протоколы в Word.
--
-- ИДЕМПОТЕНТНОСТЬ — и это проверено прогоном, а не заявлено:
--   Слияние идёт через оператор || на JSONB: существующие ключи бланка и
--   разделов, которые руководитель поправил в интерфейсе, НЕ затираются,
--   а недостающие добавляются. Массивы sections/header_fields заменяются
--   только если они пусты или отсутствуют.
--
--   Почему не jsonb_set(..., true): он перезаписывает ключ целиком, и повторная
--   выкатка стирала правки шаблона (дефект найден аудитом — прогон V495 дважды
--   возвращал doc_title к исходному и удалял добавленные поля).
--
--   Новые шаблоны — ON CONFLICT DO NOTHING.

BEGIN;

-- ── 1. Бланк и роли разделов у существующих шаблонов ────────────────────────

/* «Коммерческие / технические переговоры с заказчиком или подрядчиком».
   Особенность сценария: стороны и их позиции важнее «поручений», поэтому
   позиции сторон — отдельный раздел, а договорённости печатаются вопросами. */
UPDATE protocol_templates
   SET structure_json = jsonb_build_object(
         'letterhead',
         '{"doc_title":"ПРОТОКОЛ ПЕРЕГОВОРОВ","agenda_title":"ВОПРОСЫ ПЕРЕГОВОРОВ И ДОГОВОРЁННОСТИ",
           "header_fields":[
             {"key":"subject","label":"Предмет переговоров","required":true,
              "hint":"По какому объекту, договору или поставке идут переговоры"},
             {"key":"counterparty","label":"Контрагент","required":true,
              "hint":"Заказчик или подрядчик, с кем велись переговоры"},
             {"key":"place","label":"Место проведения","required":false},
             {"key":"chairman","label":"Председатель","required":false},
             {"key":"secretary","label":"Секретарь","required":false},
             {"key":"responsible","label":"Ответственный за исполнение","required":false},
             {"key":"basis","label":"Основание","required":false,
              "hint":"Договор, заявка, письмо — на основании чего встреча"}
           ]}'::jsonb
           || COALESCE(structure_json->'letterhead', '{}'::jsonb),
         'sections',
           CASE WHEN structure_json->'letterhead' IS NULL
                THEN '[
             {"key":"participants","title":"Участники и стороны","type":"table","role":"plain",
              "hint":"Кто присутствовал, организация, должность","required":true},
             {"key":"subject_scope","title":"Предмет переговоров","type":"text","role":"plain",
              "hint":"Что обсуждали, по какому объекту или договору","required":true},
             {"key":"positions","title":"Позиции сторон","type":"list","role":"plain",
              "hint":"Что заявила каждая сторона: требования, ограничения","required":false},
             {"key":"agreements","title":"Достигнутые договорённости","type":"list","role":"question",
              "hint":"Конкретные договорённости с формулировками","required":true},
             {"key":"open_questions","title":"Открытые вопросы","type":"list","role":"question",
              "hint":"Что осталось нерешённым и кто должен ответить","required":false},
             {"key":"assignments","title":"Поручения по итогам переговоров","type":"table","role":"plain",
              "hint":"Задача, ответственный, срок","required":true}
           ]'::jsonb
                ELSE COALESCE(NULLIF(structure_json->'sections', '[]'::jsonb), '[]'::jsonb)
           END
       ),
       updated_at = NOW()
 WHERE code = 'negotiation';

/* «Внутреннее совещание по проекту» — ровно сценарий утверждённого бланка:
   тема, присутствовали, секретарь, ответственный, вопросы и решения. */
UPDATE protocol_templates
   SET structure_json = jsonb_build_object(
         'letterhead',
         '{"doc_title":"ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ","agenda_title":"ВОПРОСЫ СОВЕЩАНИЯ И РЕШЕНИЯ",
           "header_fields":[
             {"key":"subject","label":"Тема совещания","required":true,
              "hint":"Коротко: что за совещание и по какому объекту"},
             {"key":"project","label":"Проект / объект","required":true,
              "hint":"МЛСП, ремонт ОП, наименование объекта"},
             {"key":"place","label":"Место проведения","required":false},
             {"key":"chairman","label":"Председатель","required":false},
             {"key":"secretary","label":"Секретарь","required":true},
             {"key":"responsible","label":"Ответственный за исполнение","required":true},
             {"key":"basis","label":"Основание","required":false,
              "hint":"Приказ, дорожная карта, предыдущий протокол"}
           ]}'::jsonb
           || COALESCE(structure_json->'letterhead', '{}'::jsonb),
         'sections',
           CASE WHEN structure_json->'letterhead' IS NULL
                THEN '[
             {"key":"participants","title":"Участники","type":"table","role":"plain",
              "hint":"Кто присутствовал, роль на проекте","required":true},
             {"key":"status","title":"Статус проекта","type":"text","role":"plain",
              "hint":"Где сейчас работа: этап, готовность, отклонения","required":true},
             {"key":"problems","title":"Проблемы и риски","type":"list","role":"plain",
              "hint":"Что мешает, на что обратить внимание","required":false},
             {"key":"decisions","title":"Принятые решения","type":"list","role":"question",
              "hint":"Что решили, с обоснованием","required":true},
             {"key":"assignments","title":"Поручения","type":"table","role":"plain",
              "hint":"Задача, ответственный, срок","required":true}
           ]'::jsonb
                ELSE COALESCE(NULLIF(structure_json->'sections', '[]'::jsonb), '[]'::jsonb)
           END
       ),
       updated_at = NOW()
 WHERE code = 'project';

/* «Собеседование». Бланк тот же, но наименование документа и поля другие:
   кандидат, вакансия, кто проводил; решение по этапу вместо «поручений». */
UPDATE protocol_templates
   SET structure_json = jsonb_build_object(
         'letterhead',
         '{"doc_title":"ПРОТОКОЛ СОБЕСЕДОВАНИЯ","agenda_title":"ВОПРОСЫ СОБЕСЕДОВАНИЯ И РЕШЕНИЕ",
           "header_fields":[
             {"key":"subject","label":"Кандидат и вакансия","required":true,
              "hint":"ФИО кандидата и на какую должность"},
             {"key":"interviewer","label":"Кто проводил собеседование","required":true},
             {"key":"place","label":"Место / формат","required":false,
              "hint":"Офис, видео, телефон"},
             {"key":"basis","label":"Основание","required":false,
              "hint":"Заявка на подбор, вакансия"}
           ]}'::jsonb
           || COALESCE(structure_json->'letterhead', '{}'::jsonb),
         'sections',
           CASE WHEN structure_json->'letterhead' IS NULL
                THEN '[
             {"key":"candidate","title":"Кандидат","type":"text","role":"plain",
              "hint":"ФИО, вакансия, кто проводил","required":true},
             {"key":"experience","title":"Опыт и квалификация","type":"list","role":"plain",
              "hint":"Что рассказал: опыт, инструменты, допуски","required":true},
             {"key":"answers","title":"Ответы на ключевые вопросы","type":"list","role":"plain",
              "hint":"Существенные ответы по существу вакансии","required":false},
             {"key":"impression","title":"Впечатление","type":"text","role":"plain",
              "hint":"Оценка мотивации, соответствия, рисков","required":true},
             {"key":"decision","title":"Решение по этапу","type":"text","role":"plain",
              "hint":"Приглашаем / отказ / следующий этап и кто решает","required":true},
             {"key":"assignments","title":"Следующие шаги","type":"table","role":"plain",
              "hint":"Действие, ответственный, срок","required":false}
           ]'::jsonb
                ELSE COALESCE(NULLIF(structure_json->'sections', '[]'::jsonb), '[]'::jsonb)
           END
       ),
       updated_at = NOW()
 WHERE code = 'interview';

/* «Планёрка» — короткая ежедневная встреча. Вопросов нет: есть итоги, план
   на день и блокеры, поэтому все разделы 'plain'. */
UPDATE protocol_templates
   SET structure_json = jsonb_build_object(
         'letterhead',
         '{"doc_title":"ПРОТОКОЛ ПЛАНЁРКИ","agenda_title":"ИТОГИ И ПЛАН",
           "header_fields":[
             {"key":"subject","label":"Подразделение и дата","required":true,
              "hint":"Кто проводит планёрку"},
             {"key":"chairman","label":"Проводил","required":false},
             {"key":"secretary","label":"Секретарь","required":false},
             {"key":"duration","label":"Длительность","required":false}
           ]}'::jsonb
           || COALESCE(structure_json->'letterhead', '{}'::jsonb),
         'sections',
           CASE WHEN structure_json->'letterhead' IS NULL
                THEN '[
             {"key":"participants","title":"Участники","type":"table","role":"plain",
              "hint":"Кто был","required":true},
             {"key":"done","title":"Сделано с прошлой планёрки","type":"list","role":"plain",
              "hint":"По людям или по задачам","required":true},
             {"key":"today","title":"План на сегодня","type":"list","role":"plain",
              "hint":"Что берём в работу","required":true},
             {"key":"blockers","title":"Блокеры","type":"list","role":"plain",
              "hint":"Что мешает и кто снимает","required":false},
             {"key":"notes","title":"Заметки","type":"text","role":"plain",
              "hint":"Всё остальное, что важно передать","required":false}
           ]'::jsonb
                ELSE COALESCE(NULLIF(structure_json->'sections', '[]'::jsonb), '[]'::jsonb)
           END
       ),
       updated_at = NOW()
 WHERE code = 'standup';

/* «Собрание отдела / компании» — повестка с докладами и объявлениями. */
UPDATE protocol_templates
   SET structure_json = jsonb_build_object(
         'letterhead',
         '{"doc_title":"ПРОТОКОЛ ОБЩЕГО СОБРАНИЯ","agenda_title":"ПОВЕСТКА СОБРАНИЯ И РЕШЕНИЯ",
           "header_fields":[
             {"key":"subject","label":"Тема собрания","required":true},
             {"key":"department","label":"Подразделение","required":false},
             {"key":"place","label":"Место проведения","required":false},
             {"key":"chairman","label":"Председатель","required":false},
             {"key":"secretary","label":"Секретарь","required":true},
             {"key":"responsible","label":"Ответственный за исполнение","required":true}
           ]}'::jsonb
           || COALESCE(structure_json->'letterhead', '{}'::jsonb),
         'sections',
           CASE WHEN structure_json->'letterhead' IS NULL
                THEN '[
             {"key":"participants","title":"Участники","type":"table","role":"plain",
              "hint":"Кто присутствовал, подразделение","required":true},
             {"key":"agenda","title":"Повестка","type":"list","role":"question",
              "hint":"Вопросы, которые рассматривались","required":true},
             {"key":"reports","title":"Отчёты и доклады","type":"list","role":"plain",
              "hint":"Кто что доложил, ключевые цифры","required":false},
             {"key":"decisions","title":"Решения","type":"list","role":"question",
              "hint":"Принятые решения по вопросам повестки","required":true},
             {"key":"announcements","title":"Объявления","type":"list","role":"plain",
              "hint":"Что сообщили всем","required":false},
             {"key":"assignments","title":"Поручения","type":"table","role":"plain",
              "hint":"Задача, ответственный, срок","required":true}
           ]'::jsonb
                ELSE COALESCE(NULLIF(structure_json->'sections', '[]'::jsonb), '[]'::jsonb)
           END
       ),
       updated_at = NOW()
 WHERE code = 'department';

-- ── 2. Новые сценарии ──────────────────────────────────────────────────────

/* Техническое совещание у заказчика: приёмка работ, ПНР, допуск на объект.
   Отличие от проектного: акцент на замечаниях заказчика и готовности к приёмке. */
INSERT INTO protocol_templates (code, title, kind, description, icon, sort_order, is_system, structure_json)
VALUES (
  'technical',
  'Техническое совещание с заказчиком',
  'technical',
  'Приёмка работ, ПНР, допуск на объект: замечания заказчика и готовность объекта.',
  '🛠️', 25, true,
  '{"letterhead":{
      "doc_title":"ПРОТОКОЛ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ",
      "agenda_title":"ВОПРОСЫ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ И РЕШЕНИЯ",
      "header_fields":[
        {"key":"subject","label":"Тема совещания","required":true},
        {"key":"project","label":"Объект","required":true,"hint":"Наименование объекта и адрес"},
        {"key":"customer","label":"Заказчик","required":true,"hint":"Организация и представитель"},
        {"key":"place","label":"Место проведения","required":false},
        {"key":"chairman","label":"Председатель","required":false},
        {"key":"secretary","label":"Секретарь","required":true},
        {"key":"responsible","label":"Ответственный за исполнение","required":true},
        {"key":"basis","label":"Основание","required":false,"hint":"Договор, акт, предписание"}
      ]},
    "sections":[
      {"key":"participants","title":"Участники","type":"table","role":"plain",
       "hint":"Сторона, ФИО, должность","required":true},
      {"key":"scope","title":"Готовность объекта к приёмке","type":"text","role":"plain",
       "hint":"Что выполнено, что осталось, объём в процентах","required":true},
      {"key":"customer_notes","title":"Замечания заказчика","type":"list","role":"question",
       "hint":"Каждое замечание отдельным пунктом, с формулировкой заказчика","required":true},
      {"key":"pilot_run","title":"Пусконаладочные работы","type":"list","role":"question",
       "hint":"Что требуется по ПНР: режимы, параметры, протоколы испытаний","required":false},
      {"key":"documents","title":"Документы к приёмке","type":"list","role":"plain",
       "hint":"Исполнительная документация, акты, сертификаты","required":false},
      {"key":"assignments","title":"Поручения","type":"table","role":"plain",
       "hint":"Задача, ответственный, срок","required":true}
    ]}'::jsonb
)
ON CONFLICT (code) DO NOTHING;

/* Разбор инцидента (охрана труда и промышленная безопасность). */
INSERT INTO protocol_templates (code, title, kind, description, icon, sort_order, is_system, structure_json)
VALUES (
  'incident',
  'Разбор инцидента (ОТ и ПБ)',
  'incident',
  'Разбор происшествия: обстоятельства, причины, мероприятия по недопущению.',
  '⚠️', 60, true,
  '{"letterhead":{
      "doc_title":"ПРОТОКОЛ РАЗБОРА ИНЦИДЕНТА",
      "agenda_title":"ОБСТОЯТЕЛЬСТВА, ПРИЧИНЫ И МЕРОПРИЯТИЯ",
      "header_fields":[
        {"key":"subject","label":"Что произошло","required":true,
         "hint":"Коротко: вид происшествия, дата и место"},
        {"key":"project","label":"Объект","required":true},
        {"key":"place","label":"Место проведения разбора","required":false},
        {"key":"chairman","label":"Председатель комиссии","required":true},
        {"key":"secretary","label":"Секретарь","required":true},
        {"key":"responsible","label":"Ответственный за исполнение мероприятий","required":true},
        {"key":"basis","label":"Основание","required":false,
         "hint":"Приказ о комиссии, извещение о происшествии"}
      ]},
    "sections":[
      {"key":"participants","title":"Состав комиссии и участники","type":"table","role":"plain",
       "hint":"ФИО, должность, роль в разборе","required":true},
      {"key":"circumstances","title":"Обстоятельства происшествия","type":"text","role":"plain",
       "hint":"Что произошло, когда, кто был на месте, хронология","required":true},
      {"key":"causes","title":"Причины","type":"list","role":"plain",
       "hint":"Технические и организационные причины, отдельно","required":true},
      {"key":"violations","title":"Нарушенные требования","type":"list","role":"plain",
       "hint":"Пункты правил, инструкций, наряда-допуска","required":false},
      {"key":"measures","title":"Мероприятия по недопущению","type":"list","role":"question",
       "hint":"Что делаем, чтобы не повторилось","required":true},
      {"key":"assignments","title":"Поручения и сроки","type":"table","role":"plain",
       "hint":"Задача, ответственный, срок","required":true}
    ]}'::jsonb
)
ON CONFLICT (code) DO NOTHING;

COMMIT;
