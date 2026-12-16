-- Откат V496: собеседование без поля «должность» и без флага ai_review.
--
-- Возвращает структуру шаблона к состоянию V495.
-- Данные протоколов (content_json) не трогаются: заключение ИИ может лежать
-- в уже сохранённых протоколах, и удалять его откатом схемы нельзя.

BEGIN;

UPDATE protocol_templates
   SET structure_json = '{"letterhead":{
         "doc_title":"ПРОТОКОЛ СОБЕСЕДОВАНИЯ",
         "agenda_title":"ВОПРОСЫ СОБЕСЕДОВАНИЯ И РЕШЕНИЕ",
         "header_fields":[
           {"key":"subject","label":"Кандидат и вакансия","required":true,
            "hint":"ФИО кандидата и на какую должность"},
           {"key":"interviewer","label":"Кто проводил собеседование","required":true},
           {"key":"place","label":"Место / формат","required":false,
            "hint":"Офис, видео, телефон"},
           {"key":"basis","label":"Основание","required":false,
            "hint":"Заявка на подбор, вакансия"}
         ]},
       "sections":[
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
       ]}'::jsonb,
       updated_at = NOW()
 WHERE code = 'interview';

COMMIT;
