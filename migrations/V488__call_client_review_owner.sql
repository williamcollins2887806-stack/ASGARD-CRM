-- V488: ответственный за карточку клиента из звонка
--
-- ПРОБЛЕМА (14.11.2026). Очередь call_client_review накапливала неопознанные
-- звонки без адресата: 75 записей, и никто не обязан был их закрыть. В итоге
-- «100% целевых звонков дают карточку» не выполнялось — карточка просто
-- откладывалась в никуда.
--
-- РЕШЕНИЕ. У каждой записи появляется ответственный — тот, кто принял звонок
-- (answered_by / user_id из call_history). Это НЕ всегда РП: звонок может
-- принять любой сотрудник, и он же доводит карточку. Если звонок не был
-- принят никем, ответственного нет и запись видит тот, у кого есть право
-- разбирать очередь.

ALTER TABLE call_client_review
  ADD COLUMN IF NOT EXISTS owner_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS due_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS remind_count integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN call_client_review.owner_user_id IS
  'Кто принял звонок и обязан довести карточку контрагента. NULL — звонок не принят, разбирает дежурный/админ.';
COMMENT ON COLUMN call_client_review.due_at IS
  'Крайний срок заведения карточки. По умолчанию +1 рабочий день от звонка.';
COMMENT ON COLUMN call_client_review.remind_count IS
  'Сколько раз напоминали ответственному. Растёт при рассылке напоминаний.';

-- Заполняем ответственного по уже накопленной очереди: берём того, кто
-- ответил на звонок, иначе того, кому он был назначен.
UPDATE call_client_review r
   SET owner_user_id = COALESCE(ch.answered_by, ch.user_id)
  FROM call_history ch
 WHERE ch.id = r.call_history_id
   AND r.owner_user_id IS NULL;

-- Срок: сутки от звонка; для старых записей — сутки от создания строки
-- очереди, иначе они сразу «просрочены» и шумят.
UPDATE call_client_review r
   SET due_at = COALESCE(ch.started_at, ch.created_at, r.created_at) + INTERVAL '1 day'
  FROM call_history ch
 WHERE ch.id = r.call_history_id
   AND r.due_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ccr_owner_pending
  ON call_client_review (owner_user_id, created_at DESC)
  WHERE status = 'pending';
