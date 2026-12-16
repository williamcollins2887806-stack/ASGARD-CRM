-- V519: дневной лимит генерации картинок Мимира.
--
-- Требование заказчика 01.12.2026: «лимит до 20 запросов и генераций в сутки».
--
-- ДВА счётчика, а не один — иначе лимит обходится.
-- Один вызов generate_image с count=4 тратит ОДИН запрос, но ЧЕТЫРЕ генерации.
-- Если считать только запросы, получится 20*4 = 80 картинок вместо 20.
--
-- Лимит НА ПОЛЬЗОВАТЕЛЯ, не глобальный: офис-менеджер и РП не должны мешать
-- друг другу. Сутки считаются календарные.
--
-- Почему своя таблица, а не mimir_usage_log: там только токены и нет поля
-- под картинки; добавлять колонки в чужой журнал ради одного счётчика нельзя.

CREATE TABLE IF NOT EXISTS public.mimir_image_quota (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  day         DATE NOT NULL DEFAULT CURRENT_DATE,
  requests    INTEGER NOT NULL DEFAULT 0,
  images      INTEGER NOT NULL DEFAULT 0,
  last_at     TIMESTAMP,
  UNIQUE (user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_mimir_image_quota_user_day
  ON public.mimir_image_quota (user_id, day);

COMMENT ON TABLE public.mimir_image_quota IS
  'Дневной лимит генерации картинок Мимира: 20 запросов и 20 генераций на пользователя. V519';
COMMENT ON COLUMN public.mimir_image_quota.requests IS
  'Сколько раз вызывали generate_image (один вызов = 1 запрос, даже если count=4)';
COMMENT ON COLUMN public.mimir_image_quota.images IS
  'Сколько картинок фактически сгенерировано (count суммируется)';
