-- V489: антидубль уведомлений + ответственный по переводу
--
-- 1) Уведомления имеют dedup_key/day_key, но БЕЗ уникального индекса, а в
--    таблице уже 3211 групп дублей (баг прошлых рассылок). Прежде чем ставить
--    уникальный индекс, оставляем по одной (самой свежей) строке на ключ.
--
--    Крон очереди карточек (14.11.2026) опирается на этот индекс, чтобы слать
--    ОДНО сводное уведомление на человека в день, а не по одному на звонок.

-- Шаг 1: снять дубли. Оставляем строку с наибольшим id в каждой группе
-- (самая новая запись; прочитанность берём как есть — уведомление старое).
DELETE FROM notifications n
 USING notifications keep
 WHERE n.dedup_key IS NOT NULL
   AND n.dedup_key <> ''
   AND keep.dedup_key = n.dedup_key
   AND keep.id > n.id;

-- Шаг 2: уникальность. Частичный индекс: строки без ключа не мешают.
CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedup_key_uniq
  ON notifications (dedup_key)
  WHERE dedup_key IS NOT NULL AND dedup_key <> '';

COMMENT ON INDEX notifications_dedup_key_uniq IS
  'Идемпотентность уведомлений: повторный INSERT с тем же dedup_key молча пропускается.';

-- Шаг 3: быстрый поиск «что висит на сотруднике» в очереди карточек.
CREATE INDEX IF NOT EXISTS idx_ccr_owner_status
  ON call_client_review (owner_user_id)
  WHERE status = 'pending';
