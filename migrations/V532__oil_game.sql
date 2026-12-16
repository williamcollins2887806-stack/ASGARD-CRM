-- V532: ASGARD OIL — серверный прогресс игры.
--
-- Прогресс игры живёт на сервере, а не в localStorage: иначе рейтинг
-- рисуется по снапшотам, а руны накручиваются правкой localStorage.
--
-- Две валюты, которые нельзя путать:
--   gamification_wallets.runes — руны РАБОЧЕГО (смены, квесты, дуэли);
--   oil_game_wallet.runes_game — руны ИГРОВЫЕ (продажа нефти на поле).
-- Обменник двигает их между собой, курс хранится в oil_game_exchange_rates,
-- чтобы менять без деплоя.
--
-- Резервуар ОДИН на поле игрока и мерит часы пассива: 4 ч база, 14 ч на 5 ур.,
-- до 16 ч с талантом. Поле офлайна ограничено именно им.

-- ── игрок ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.oil_game_players (
  id                BIGSERIAL PRIMARY KEY,
  employee_id       INTEGER NOT NULL UNIQUE REFERENCES public.employees(id) ON DELETE CASCADE,
  -- на случай, если у игрока нет привязки к рабочему аккаунту
  user_id           INTEGER REFERENCES public.users(id) ON DELETE SET NULL,

  current_location  VARCHAR(32) NOT NULL DEFAULT 'yard',
  reservoir_level   SMALLINT NOT NULL DEFAULT 0 CHECK (reservoir_level BETWEEN 0 AND 5),
  eff_level         SMALLINT NOT NULL DEFAULT 0 CHECK (eff_level >= 0),

  -- накоплено в резервуаре поля, баррелей
  stored            NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (stored >= 0),
  rage              SMALLINT NOT NULL DEFAULT 0 CHECK (rage BETWEEN 0 AND 100),
  shout_until       TIMESTAMPTZ,

  -- антиспам пуша «хранилища полны»: пока игрок не собрал, второй пуш не уходит
  notified_full_at  TIMESTAMPTZ,
  -- последний сбор: от него считаем офлайн
  last_sync_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  settings          JSONB NOT NULL DEFAULT '{"sound":true,"music":false,"vibration":true,"push":true,"hide_in_rating":false}'::jsonb,

  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oil_game_players_sync
  ON public.oil_game_players (last_sync_at);
CREATE INDEX IF NOT EXISTS idx_oil_game_players_user
  ON public.oil_game_players (user_id) WHERE user_id IS NOT NULL;

-- ── кошелёк игровых рун ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.oil_game_wallet (
  player_id    BIGINT PRIMARY KEY REFERENCES public.oil_game_players(id) ON DELETE CASCADE,
  -- целые руны
  runes_game   BIGINT NOT NULL DEFAULT 0 CHECK (runes_game >= 0),
  -- дробный остаток от продажи нефти, чтобы копейки не терялись
  rune_fraction NUMERIC(6,4) NOT NULL DEFAULT 0 CHECK (rune_fraction >= 0 AND rune_fraction < 1),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── локации ─────────────────────────────────────────────────────────────────
-- Открытые локации. Закрытая локация просто отсутствует в таблице.
CREATE TABLE IF NOT EXISTS public.oil_game_fields (
  id            BIGSERIAL PRIMARY KEY,
  player_id     BIGINT NOT NULL REFERENCES public.oil_game_players(id) ON DELETE CASCADE,
  location_id   VARCHAR(32) NOT NULL,
  -- максимальная достигнутая ступень на этом поле (для условий открытия)
  max_tier      SMALLINT NOT NULL DEFAULT 0 CHECK (max_tier BETWEEN 0 AND 6),
  unlocked_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (player_id, location_id)
);

-- ── качалки ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.oil_game_rigs (
  id            BIGSERIAL PRIMARY KEY,
  player_id     BIGINT NOT NULL REFERENCES public.oil_game_players(id) ON DELETE CASCADE,
  location_id   VARCHAR(32) NOT NULL,
  slot          SMALLINT NOT NULL CHECK (slot BETWEEN 1 AND 12),
  tier          SMALLINT NOT NULL DEFAULT 1 CHECK (tier BETWEEN 1 AND 6),
  motor_level   SMALLINT NOT NULL DEFAULT 0 CHECK (motor_level BETWEEN 0 AND 20),
  drill_level   SMALLINT NOT NULL DEFAULT 0 CHECK (drill_level BETWEEN 0 AND 20),
  tank_level    SMALLINT NOT NULL DEFAULT 0 CHECK (tank_level BETWEEN 0 AND 20),
  UNIQUE (player_id, location_id, slot)
);

CREATE INDEX IF NOT EXISTS idx_oil_game_rigs_field
  ON public.oil_game_rigs (player_id, location_id);

-- ── обменник ────────────────────────────────────────────────────────────────
-- Курс в БД, а не в коде: меняется без деплоя.
-- in_per_field: сколько игровых рун даёт одна рабочая (1 → 100);
-- out_per_field: сколько игровых рун нужно на одну рабочую при выводе (2000 → 1).
-- Асимметрия не случайна: зеркальный курс позволял гонять руны туда-обратно
-- без потерь, то есть обменивать рабочие руны сами на себя.
CREATE TABLE IF NOT EXISTS public.oil_game_exchange_rates (
  id                SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  in_per_field      INTEGER NOT NULL DEFAULT 100 CHECK (in_per_field > 0),
  out_per_field     INTEGER NOT NULL DEFAULT 2000 CHECK (out_per_field > 0),
  daily_in_cap      INTEGER NOT NULL DEFAULT 5000 CHECK (daily_in_cap > 0),
  daily_out_cap     INTEGER NOT NULL DEFAULT 5 CHECK (daily_out_cap > 0),
  min_tenure_days   SMALLINT NOT NULL DEFAULT 7 CHECK (min_tenure_days >= 0),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.oil_game_exchange_rates (id) VALUES (1)
  ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.oil_game_exchange (
  id            BIGSERIAL PRIMARY KEY,
  player_id     BIGINT NOT NULL REFERENCES public.oil_game_players(id) ON DELETE CASCADE,
  -- 'in'  = рабочие → игровые, 'out' = игровые → рабочие
  direction     VARCHAR(3) NOT NULL CHECK (direction IN ('in', 'out')),
  field_amount  INTEGER NOT NULL CHECK (field_amount > 0),
  game_amount   BIGINT NOT NULL CHECK (game_amount > 0),
  rate          INTEGER NOT NULL,
  -- день по МСК: лимиты считаются по нему, а не по UTC
  day_msk       DATE NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oil_game_exchange_limits
  ON public.oil_game_exchange (player_id, direction, day_msk);

-- ── бусты ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.oil_game_boosts (
  id            BIGSERIAL PRIMARY KEY,
  player_id     BIGINT NOT NULL REFERENCES public.oil_game_players(id) ON DELETE CASCADE,
  kind          VARCHAR(16) NOT NULL,
  multiplier    NUMERIC(6,3) NOT NULL DEFAULT 1,
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oil_game_boosts_active
  ON public.oil_game_boosts (player_id, expires_at);

-- ── рейтинг ─────────────────────────────────────────────────────────────────
-- Сила поля = сумма ступеней всех качалок. Обычное view: считается быстро,
-- а кэшировать рейтинг ради 12 качалок на игрока незачем.
CREATE OR REPLACE VIEW public.oil_game_leaderboard AS
SELECT
  p.id                                   AS player_id,
  p.employee_id,
  e.fio                                  AS name,
  p.current_location,
  COALESCE(w.runes_game, 0)              AS runes_game,
  COALESCE(power.power, 0)               AS field_power,
  COALESCE(power.rigs, 0)                AS rigs_count,
  COALESCE(power.max_tier, 0)            AS max_tier,
  (COALESCE(p.settings->>'hide_in_rating', 'false') = 'true') AS hidden,
  p.created_at,
  p.last_sync_at
FROM public.oil_game_players p
JOIN public.employees e ON e.id = p.employee_id
LEFT JOIN public.oil_game_wallet w ON w.player_id = p.id
LEFT JOIN LATERAL (
  SELECT SUM(r.tier) AS power, COUNT(*) AS rigs, MAX(r.tier) AS max_tier
  FROM public.oil_game_rigs r
  WHERE r.player_id = p.id AND r.location_id = p.current_location
) power ON TRUE;

-- ── комментарии ─────────────────────────────────────────────────────────────
COMMENT ON TABLE  public.oil_game_players IS
  'ASGARD OIL: прогресс игрока. Авторитет — сервер, localStorage только кэш.';
COMMENT ON COLUMN public.oil_game_players.reservoir_level IS
  'Резервуар поля 0..5: держит 4/6/8/10/12/14 ч пассива, с талантом до 16 ч';
COMMENT ON COLUMN public.oil_game_players.notified_full_at IS
  'Когда отправлен пуш «хранилища полны». Пока игрок не собрал — второй не шлём';
COMMENT ON TABLE  public.oil_game_exchange_rates IS
  'Курс обменника рун: вход 1:100, выход 2000:1 (асимметрия закрывает круг без потерь)';
