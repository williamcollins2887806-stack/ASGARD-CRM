-- V585: кадр распознавания, снятый при отметке выхода.
-- Файл лежит в private-files/mark-frames, вне статической раздачи /uploads/.
-- image_sha уже есть в V521: сюда пишется sha256 сохранённого кадра.

ALTER TABLE public.attendance_marks
  ADD COLUMN IF NOT EXISTS frame_path TEXT;

COMMENT ON COLUMN public.attendance_marks.frame_path IS
  'Относительный путь кадра отметки в private-files. Смотреть только через ACL-роут.';
