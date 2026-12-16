-- down V560
ALTER TABLE market_card_archetypes DROP COLUMN IF EXISTS passport_count;
DROP TABLE IF EXISTS market_passports;
