-- V586: пресеты доступа к модулю «График офиса» (office_schedule) в role_presets.
-- Причина (26.12.2026): в UI «График офиса» открыт ролям из роутов
-- /api/office-attendance/* (READ_ROLES) и /api/daily-presence/board (BOARD_ROLES),
-- а модуль office_schedule в role_presets у части из них отсутствовал — в
-- частности у TO (в прод-пресетах TO были только cash, chat_groups, permits).
-- Из-за этого SQL-доступ Мимира (tableAllowedForRole) и инструмент
-- get_office_schedule отвечали TO отказом там, где интерфейс данные показывает.
--
-- Идемпотентно и без даунгрейда: ON CONFLICT ... DO UPDATE через OR —
-- существующие права не понижаются, только добавляется can_read.
-- Состав ролей = объединение READ_ROLES (office-attendance) и BOARD_ROLES
-- (daily-presence) плюс ADMIN/DIRECTOR/OFFICE_MANAGER/CHIEF_ENGINEER.

INSERT INTO role_presets (role, module_key, can_read, can_write, can_delete) VALUES
  ('ADMIN',          'office_schedule', true, false, false),
  ('TO',             'office_schedule', true, false, false),
  ('HEAD_TO',        'office_schedule', true, false, false),
  ('HEAD_PM',        'office_schedule', true, false, false),
  ('BUH',            'office_schedule', true, false, false),
  ('HR',             'office_schedule', true, false, false),
  ('HR_MANAGER',     'office_schedule', true, false, false),
  ('DIRECTOR_GEN',   'office_schedule', true, false, false),
  ('DIRECTOR_COMM',  'office_schedule', true, false, false),
  ('DIRECTOR_DEV',   'office_schedule', true, false, false),
  ('DIRECTOR',       'office_schedule', true, false, false),
  ('OFFICE_MANAGER', 'office_schedule', true, false, false),
  ('CHIEF_ENGINEER', 'office_schedule', true, false, false)
ON CONFLICT (role, module_key) DO UPDATE SET
  can_read = role_presets.can_read OR EXCLUDED.can_read;
