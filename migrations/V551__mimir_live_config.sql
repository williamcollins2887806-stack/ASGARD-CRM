-- V551: настройки Мимир Live в settings.
--
-- Ключ PlusVibe, адрес голосового шлюза и тариф кладём в `settings`, а не в .env:
--   • .env копируется на прод скриптами и попадает в бекапы — ключ утечёт;
--   • settings.ai_config уже так работает для OPENAI_API_KEY (см. ai-provider.js),
--     это тот же канал, менять его под новую задачу не надо;
--   • РП-админ может поменять тариф без рестарта сервиса.
--
-- Начальное значение — заглушка без ключа. Ключ ставится руками через
-- админку или SQL, в git не попадает никогда.

INSERT INTO settings (key, value_json)
SELECT 'mimir_live_config',
       '{
          "live_url": "wss://plusvibeapi.ru/v1/live/sessions",
          "live_model": "gpt-live-1",
          "voice": "marin",
          "audio_format": "audio/pcm",
          "audio_rate": 24000,
          "price_per_min_rub": 6.77,
          "max_session_minutes": 30,
          "daily_limit_rub": 300,
          "enabled": false
        }'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'mimir_live_config');

COMMENT ON TABLE settings IS
  'Параметры приложения. mimir_live_config — голосовой шлюз Мимир Live (ключ ставится руками, в git не попадает).';
