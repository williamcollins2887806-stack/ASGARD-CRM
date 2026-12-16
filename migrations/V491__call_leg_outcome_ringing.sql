-- V491: outcome 'ringing' для плеча перевода.
--
-- Зачем. Плечо перевода (role transfer_blind/transfer_consult) создаётся В
-- МОМЕНТ запроса перевода — до того, как цель сняла трубку. Раньше сразу
-- писали outcome='bridged', то есть «соединено». Если цель не отвечала,
-- запись всё равно говорила «разговор состоялся», и в журнале звонок
-- числился за сотрудником, который трубку не брал.
--
-- Пример (звонок #3334, 19.11.2026): перевод на Морозова И. (3475),
-- CDR = NO ANSWER, 15 с ринга, затем возврат инициатору. В pbx_call_legs
-- стояло 'bridged' → задача ушла Морозову, а в карточке он значился
-- разговаривавшим.
--
-- Теперь при создании плеча ставится 'ringing', а итог уточняет обработчик
-- AMI DialEnd (ANSWER→bridged, NOANSWER→timeout, BUSY→busy,
-- CANCEL→cancelled, CONGESTION/CHANUNAVAIL→failed).

ALTER TABLE pbx_call_legs DROP CONSTRAINT IF EXISTS pbx_call_legs_outcome_check;

ALTER TABLE pbx_call_legs
  ADD CONSTRAINT pbx_call_legs_outcome_check
  CHECK (outcome IS NULL OR outcome = ANY (ARRAY[
    'ringing'::text,
    'answered'::text,
    'timeout'::text,
    'busy'::text,
    'rejected'::text,
    'no_dtmf'::text,
    'failed'::text,
    'cancelled'::text,
    'bridged'::text
  ]));

COMMENT ON COLUMN pbx_call_legs.outcome IS
  'Итог плеча. ringing = идёт набор (плечо перевода до ответа цели), '
  'bridged = разговор состоялся, timeout/busy/cancelled/failed = не соединилось.';

-- ВАЖНО (20.11.2026): здесь БЫЛ блок UPDATE по конкретному звонку
-- pbx_call_legs (call_id = 'pbx_1795098636.352'). Он затирал ручную правку:
-- миграции прогоняются повторно (npm run migrate), и каждый прогон возвращал
-- outcome='timeout' поверх выставленного 'bridged'.
--
-- Миграция меняет СХЕМУ, а не данные отдельной записи. Правка данных одного
-- звонка должна быть разовым скриптом или ручным SQL, иначе она «воскресает».
-- Блок удалён. Запись в журнале migrations (V491, applied) не трогаем —
-- constraint уже создан, файл приведён в соответствие с фактическим DDL.
