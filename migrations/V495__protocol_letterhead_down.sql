-- Откат V495: убрать бланк, роли разделов и новые сценарии.
--
-- Существующие шаблоны возвращаются к состоянию V488: удаляются ключи
-- letterhead/role и восстанавливается исходный набор разделов.
-- Данные протоколов не трогаем — content_json хранится отдельно.

BEGIN;

UPDATE protocol_templates
   SET structure_json = '{"sections":[
         {"key":"participants","title":"Участники и стороны","type":"table","hint":"Кто присутствовал, организация, должность","required":true},
         {"key":"agenda","title":"Предмет переговоров","type":"text","hint":"Что обсуждали, по какому объекту или договору","required":true},
         {"key":"positions","title":"Позиции сторон","type":"list","hint":"Что заявила каждая сторона: требования, ограничения","required":false},
         {"key":"agreements","title":"Достигнутые договорённости","type":"list","hint":"Конкретные договорённости с формулировками","required":true},
         {"key":"open_questions","title":"Открытые вопросы","type":"list","hint":"Что осталось нерешённым и кто должен ответить","required":false},
         {"key":"assignments","title":"Поручения","type":"table","hint":"Задача, ответственный, срок","required":true}
       ]}'::jsonb,
       updated_at = NOW()
 WHERE code = 'negotiation';

UPDATE protocol_templates
   SET structure_json = '{"sections":[
         {"key":"participants","title":"Участники","type":"table","hint":"Кто присутствовал, роль на проекте","required":true},
         {"key":"status","title":"Статус проекта","type":"text","hint":"Где сейчас работа: этап, готовность, отклонения","required":true},
         {"key":"problems","title":"Проблемы и риски","type":"list","hint":"Что мешает, на что обратить внимание","required":false},
         {"key":"decisions","title":"Принятые решения","type":"list","hint":"Что решили, с обоснованием","required":true},
         {"key":"assignments","title":"Поручения","type":"table","hint":"Задача, ответственный, срок","required":true}
       ]}'::jsonb,
       updated_at = NOW()
 WHERE code = 'project';

UPDATE protocol_templates
   SET structure_json = '{"sections":[
         {"key":"candidate","title":"Кандидат","type":"text","hint":"ФИО, вакансия, кто проводил","required":true},
         {"key":"experience","title":"Опыт и квалификация","type":"list","hint":"Что рассказал: опыт, инструменты, допуски","required":true},
         {"key":"answers","title":"Ответы на ключевые вопросы","type":"list","hint":"Существенные ответы по существу вакансии","required":false},
         {"key":"impression","title":"Впечатление","type":"text","hint":"Оценка мотивации, соответствия, рисков","required":true},
         {"key":"decision","title":"Решение","type":"text","hint":"Приглашаем / отказ / следующий этап и кто решает","required":true},
         {"key":"assignments","title":"Следующие шаги","type":"table","hint":"Действие, ответственный, срок","required":false}
       ]}'::jsonb,
       updated_at = NOW()
 WHERE code = 'interview';

UPDATE protocol_templates
   SET structure_json = '{"sections":[
         {"key":"participants","title":"Участники","type":"table","hint":"Кто был","required":true},
         {"key":"done","title":"Сделано с прошлой планёрки","type":"list","hint":"По людям или по задачам","required":true},
         {"key":"today","title":"План на сегодня","type":"list","hint":"Что берём в работу","required":true},
         {"key":"blockers","title":"Блокеры","type":"list","hint":"Что мешает и кто снимает","required":false},
         {"key":"notes","title":"Заметки","type":"text","hint":"Всё остальное, что важно передать","required":false}
       ]}'::jsonb,
       updated_at = NOW()
 WHERE code = 'standup';

UPDATE protocol_templates
   SET structure_json = '{"sections":[
         {"key":"participants","title":"Участники","type":"table","hint":"Кто присутствовал, подразделение","required":true},
         {"key":"agenda","title":"Повестка","type":"list","hint":"Вопросы, которые рассматривались","required":true},
         {"key":"reports","title":"Отчёты и доклады","type":"list","hint":"Кто что доложил, ключевые цифры","required":false},
         {"key":"decisions","title":"Решения","type":"list","hint":"Принятые решения по вопросам повестки","required":true},
         {"key":"announcements","title":"Объявления","type":"list","hint":"Что сообщили всем","required":false},
         {"key":"assignments","title":"Поручения","type":"table","hint":"Задача, ответственный, срок","required":true}
       ]}'::jsonb,
       updated_at = NOW()
 WHERE code = 'department';

DELETE FROM protocol_templates WHERE code IN ('technical', 'incident');

COMMIT;
