-- V523: геозоны объектов
--
-- Источник адреса — уже существующие данные CRM: works.site_id -> sites(address, lat, lng).
-- Отдельного списка объектов НЕ заводим: он бы неизбежно разошёлся с CRM.
--
-- Радиус: не более 100 метров (раздел 23 архитектуры). Ограничение держим
-- CHECK-ом в БД, а не только в UI: иначе один скрипт может поставить 500 м
-- и никто не заметит.
--
-- Если у sites нет координат — центр ставится вручную (клик по карте) и
-- сохраняется здесь. Эта запись — источник истины для проверки, sites остаётся
-- источником адреса.

CREATE TABLE IF NOT EXISTS public.attendance_geofences (
  id          BIGSERIAL PRIMARY KEY,

  work_id     INTEGER NOT NULL REFERENCES public.works(id),
  site_id     INTEGER REFERENCES public.sites(id),

  lat         NUMERIC(10,7) NOT NULL,
  lng         NUMERIC(10,7) NOT NULL,
  radius_m    INTEGER NOT NULL DEFAULT 100,
  address     TEXT,

  updated_by  INTEGER REFERENCES public.users(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT attendance_geofences_work_key UNIQUE (work_id),
  CONSTRAINT attendance_geofences_radius_chk CHECK (radius_m > 0 AND radius_m <= 100),
  CONSTRAINT attendance_geofences_lat_chk CHECK (lat BETWEEN -90 AND 90),
  CONSTRAINT attendance_geofences_lng_chk CHECK (lng BETWEEN -180 AND 180)
);

CREATE INDEX IF NOT EXISTS idx_attendance_geofences_site
  ON public.attendance_geofences (site_id);

COMMENT ON TABLE public.attendance_geofences IS
  'Attendance 3.0: центр и радиус геозоны объекта. Радиус жёстко <= 100 м. Источник адреса — sites. V523';
COMMENT ON COLUMN public.attendance_geofences.radius_m IS
  'Радиус в метрах, 1..100. Ограничение в БД, не только в UI (раздел 23 архитектуры).';
COMMENT ON COLUMN public.attendance_geofences.lat IS
  'Центр зоны. Берётся из sites.lat, иначе ставится вручную по карте. Каноническое имя (ADR-8).';
