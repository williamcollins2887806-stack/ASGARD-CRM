-- V490: где ответили на звонок — браузер или мобильный
--
-- Требование 19.11.2026: «сделай так, чтобы видно было, как ответил —
-- в браузере или мобильный».
--
-- Зачем отдельная колонка, а не pbx_call_legs: у звонков из Mango/GSM
-- плечи могут отсутствовать, а вопрос «как ответили» задаётся всегда.
-- Плюс это дешёвое поле для журнала: один столбец вместо JOIN с плечами.
--
-- Значения:
--   'webrtc'  — принят в браузере (PJSIP/u<id>)
--   'mobile'  — принят на мобильном (GSM через транк)
--   'unknown' — принят, но канал не определён (старые звонки, Mango-путь)
--   NULL      — звонок не принят (пропущен, голосовая почта)

ALTER TABLE call_history
  ADD COLUMN IF NOT EXISTS answer_via varchar(16);

COMMENT ON COLUMN call_history.answer_via IS
  'Где приняли звонок: webrtc (браузер) | mobile (телефон) | unknown. NULL — не принят.';

-- Быстрый фильтр/сортировка в журнале по способу ответа.
CREATE INDEX IF NOT EXISTS idx_call_history_answer_via
  ON call_history (answer_via)
  WHERE answer_via IS NOT NULL;
