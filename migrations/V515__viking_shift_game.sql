-- V515: игра «Вахта» (viking shift) — отдельная аркада Field PWA
-- Валюта: игровое серебро. НЕ трогает gamification_wallets / руны / зарплату.

CREATE TABLE IF NOT EXISTS game_players (
  employee_id     INTEGER PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  callsign        TEXT UNIQUE,
  title           TEXT NOT NULL DEFAULT 'Новичок смены',
  level           INTEGER NOT NULL DEFAULT 1,
  xp              INTEGER NOT NULL DEFAULT 0,
  silver          INTEGER NOT NULL DEFAULT 0,
  avatar_key      TEXT NOT NULL DEFAULT 'volund',
  crew_id         INTEGER,
  allow_stand_in  BOOLEAN NOT NULL DEFAULT FALSE,
  first_win_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT game_players_callsign_len CHECK (callsign IS NULL OR (char_length(callsign) BETWEEN 3 AND 12))
);

CREATE TABLE IF NOT EXISTS game_ranks (
  level    INTEGER PRIMARY KEY,
  name     TEXT NOT NULL,
  xp_min   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS game_sites (
  site_key    TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  map_x       NUMERIC(5,2) NOT NULL DEFAULT 50,
  map_y       NUMERIC(5,2) NOT NULL DEFAULT 50,
  unlock_day  INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS game_jobs_catalog (
  job_key       TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  site_key      TEXT REFERENCES game_sites(site_key),
  stage         INTEGER NOT NULL DEFAULT 1,
  teaser_art    TEXT,
  active        BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS game_days (
  day_date       DATE PRIMARY KEY,
  site_key       TEXT NOT NULL REFERENCES game_sites(site_key),
  weather        TEXT NOT NULL DEFAULT 'clear',
  modifier       JSONB NOT NULL DEFAULT '{}'::jsonb,
  jobs           JSONB NOT NULL DEFAULT '[]'::jsonb,
  mimir_intro    TEXT,
  generated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  fallback       BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS game_sessions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  job_key       TEXT NOT NULL REFERENCES game_jobs_catalog(job_key),
  day_date      DATE NOT NULL,
  seed          BIGINT NOT NULL,
  params        JSONB NOT NULL DEFAULT '{}'::jsonb,
  token_hash    TEXT NOT NULL,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at    TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '10 minutes'),
  result        JSONB,
  score         NUMERIC(6,2),
  stars         SMALLINT,
  finished_at   TIMESTAMPTZ,
  CONSTRAINT game_sessions_stars CHECK (stars IS NULL OR stars BETWEEN 0 AND 3)
);

CREATE INDEX IF NOT EXISTS idx_game_sessions_emp
  ON game_sessions (employee_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_game_sessions_open
  ON game_sessions (employee_id)
  WHERE finished_at IS NULL;

CREATE TABLE IF NOT EXISTS game_runs_daily (
  employee_id   INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  day_date      DATE NOT NULL,
  sessions      INTEGER NOT NULL DEFAULT 0,
  silver        INTEGER NOT NULL DEFAULT 0,
  xp            INTEGER NOT NULL DEFAULT 0,
  streak        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (employee_id, day_date)
);

CREATE TABLE IF NOT EXISTS game_crews (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  invite_code TEXT UNIQUE NOT NULL,
  owner_id    INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS game_stand_ins (
  session_id  UUID PRIMARY KEY REFERENCES game_sessions(id) ON DELETE CASCADE,
  owner_id    INTEGER NOT NULL REFERENCES employees(id),
  actor_id    INTEGER NOT NULL REFERENCES employees(id),
  share_pct   INTEGER NOT NULL DEFAULT 30,
  silver      INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS game_shop (
  code        TEXT PRIMARY KEY,
  category    TEXT NOT NULL,
  name        TEXT NOT NULL,
  price       INTEGER NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'cosmetic',
  rank_min    INTEGER NOT NULL DEFAULT 1,
  season      TEXT
);

CREATE TABLE IF NOT EXISTS game_assets (
  asset_key   TEXT PRIMARY KEY,
  path        TEXT NOT NULL,
  prompt_hash TEXT,
  score       INTEGER,
  cost_rub    NUMERIC(8,2),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS game_events (
  id            BIGSERIAL PRIMARY KEY,
  employee_id   INTEGER REFERENCES employees(id),
  kind          TEXT NOT NULL,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_game_events_emp ON game_events (employee_id, created_at DESC);

-- Сиды: ранги
INSERT INTO game_ranks (level, name, xp_min) VALUES
  (1,  'Трэль',           0),
  (2,  'Карл',          100),
  (3,  'Бонд',          250),
  (4,  'Херсир',        500),
  (5,  'Дренг',         900),
  (6,  'Хускарл',      1500),
  (7,  'Ярл',          2400),
  (8,  'Скальд смены', 3600),
  (9,  'Тан',          5200),
  (10, 'Конунг',       7500)
ON CONFLICT (level) DO NOTHING;

-- Сиды: объекты промысла
INSERT INTO game_sites (site_key, name, kind, map_x, map_y, unlock_day) VALUES
  ('weld_yard',    'Сварочный двор',   'weld',    42, 55, 1),
  ('pump_pad',     'Качалка №3',       'pump',    68, 40, 1),
  ('sludge_pit',   'Шламовый амбар',   'sludge',  28, 70, 2),
  ('iso_line',     'Линия изоляции',   'wrap',    55, 28, 2),
  ('tank_wash',    'Мойка ёмкости',    'clean',   75, 62, 3),
  ('deck_mop',     'Палуба',           'mop',     35, 38, 3),
  ('drill_shelf',  'Буровая шельф',    'drill',   82, 22, 4)
ON CONFLICT (site_key) DO NOTHING;

INSERT INTO game_jobs_catalog (job_key, name, site_key, stage, teaser_art, active) VALUES
  ('weld',   'Заварка шва',     'weld_yard',   1, NULL,                  TRUE),
  ('pump',   'Качалка нефти',   'pump_pad',    2, 'teasers/pumpjack.svg', FALSE),
  ('sludge', 'Чистка шлама',    'sludge_pit',  2, NULL,                  FALSE),
  ('wrap',   'Изоляция',        'iso_line',    2, NULL,                  FALSE),
  ('clean',  'Мойка ёмкости',   'tank_wash',   2, 'teasers/wash-tank.svg', FALSE),
  ('mop',    'Уборка палубы',   'deck_mop',    2, NULL,                  FALSE),
  ('drill',  'Бурение',         'drill_shelf', 2, NULL,                  FALSE)
ON CONFLICT (job_key) DO NOTHING;

INSERT INTO game_shop (code, category, name, price, kind, rank_min) VALUES
  ('helm_iron',   'outfit',  'Железный шлем',     80,  'cosmetic', 1),
  ('torch_gold',  'tool',    'Золотой факел',    120,  'cosmetic', 2),
  ('cape_navy',   'outfit',  'Плащ флота',       150,  'cosmetic', 3),
  ('theme_aurora','theme',   'Тема Северное сияние', 200, 'cosmetic', 4)
ON CONFLICT (code) DO NOTHING;
