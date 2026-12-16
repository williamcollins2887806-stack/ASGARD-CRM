-- V532 down: откат серверного прогресса ASGARD OIL.
-- Порядок обратный зависимостям: view, потом журналы, потом справочники.

DROP VIEW IF EXISTS public.oil_game_leaderboard;

DROP INDEX IF EXISTS public.idx_oil_game_boosts_active;
DROP TABLE IF EXISTS public.oil_game_boosts;

DROP INDEX IF EXISTS public.idx_oil_game_exchange_limits;
DROP TABLE IF EXISTS public.oil_game_exchange;
DROP TABLE IF EXISTS public.oil_game_exchange_rates;

DROP INDEX IF EXISTS public.idx_oil_game_rigs_field;
DROP TABLE IF EXISTS public.oil_game_rigs;

DROP TABLE IF EXISTS public.oil_game_fields;

DROP TABLE IF EXISTS public.oil_game_wallet;

DROP INDEX IF EXISTS public.idx_oil_game_players_user;
DROP INDEX IF EXISTS public.idx_oil_game_players_sync;
DROP TABLE IF EXISTS public.oil_game_players;
