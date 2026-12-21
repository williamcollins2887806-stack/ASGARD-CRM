-- V578: голосовой ИИ-агент на Yandex Speech Realtime (журнал звонков ИИ, кампании, действия, DNC, callbacks, leads).
-- Идемпотентно (IF NOT EXISTS). В call_history (Mango/CRM) тестовые звонки не пишутся.

CREATE TABLE IF NOT EXISTS voice_realtime_campaigns (
  id bigserial PRIMARY KEY,
  type text NOT NULL,
  title text,
  status text NOT NULL DEFAULT 'draft',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS voice_realtime_targets (
  id bigserial PRIMARY KEY,
  campaign_id bigint NOT NULL REFERENCES voice_realtime_campaigns(id) ON DELETE CASCADE,
  phone_e164 text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  call_id uuid,
  outcome jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, phone_e164)
);
CREATE INDEX IF NOT EXISTS idx_vrt_campaign_status ON voice_realtime_targets(campaign_id, status);

CREATE TABLE IF NOT EXISTS voice_realtime_calls (
  id bigserial PRIMARY KEY,
  call_id uuid UNIQUE NOT NULL,
  campaign_id bigint REFERENCES voice_realtime_campaigns(id),
  target_id bigint REFERENCES voice_realtime_targets(id),
  scenario_id text,
  phone_e164 text,
  direction text,
  status text,
  started_at timestamptz,
  ended_at timestamptz,
  duration_ms integer,
  outcome jsonb,
  transcript jsonb,
  metrics jsonb,
  actions jsonb,
  quality_score integer,
  dry_run boolean NOT NULL DEFAULT false,
  error text,
  recording_path text,
  recording_url text,
  recording_size_bytes bigint,
  asterisk_uniqueid text,
  asterisk_channel text,
  call_history_id bigint REFERENCES call_history(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_vrc_started ON voice_realtime_calls(started_at DESC);

CREATE TABLE IF NOT EXISTS voice_realtime_actions (
  id bigserial PRIMARY KEY,
  idempotency_key text UNIQUE NOT NULL,
  call_id uuid REFERENCES voice_realtime_calls(call_id) ON DELETE SET NULL,
  action text NOT NULL,
  ids integer[] NOT NULL DEFAULT '{}',
  dry_run boolean NOT NULL DEFAULT false,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_vra_ids ON voice_realtime_actions USING GIN (ids);

CREATE TABLE IF NOT EXISTS voice_realtime_dnc (
  phone_e164 text PRIMARY KEY,
  reason text,
  source text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS voice_realtime_callbacks (
  id bigserial PRIMARY KEY,
  target_id bigint REFERENCES voice_realtime_targets(id) ON DELETE SET NULL,
  phone_e164 text,
  at timestamptz NOT NULL,
  reason text,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS voice_realtime_leads (
  id bigserial PRIMARY KEY,
  campaign_id bigint REFERENCES voice_realtime_campaigns(id) ON DELETE SET NULL,
  phone_e164 text,
  payload jsonb,
  status text,
  created_at timestamptz NOT NULL DEFAULT now()
);
