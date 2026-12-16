-- V514: Remove real-world privilege prizes from worker inventories.
-- Catalog already paused in V305. Workers get runes compensation = 3 × REAL cost.
--
-- IMPORTANT: do NOT use current gamification_shop_items.price_runes — after V191
-- those are ×2. Cost at acquire/buy time (V191 backup + shop_buy ledger):
--   Выходной 6000, Приоритет 4500, Обед 900, Доп.спин 600
-- Correct ×3 total for the 7 prod rows = 57600 runes.
--
-- Prod 2026-11-23: first pass wrongly used post-V191 prices (115200).
-- Same day FIX clawed back half via note privilege_prize_removal_x3_FIX_*.
-- Idempotent: no-op if matching inventory rows are already gone.

DO $$
DECLARE
  r RECORD;
  new_bal int;
  n int;
  cost int;
BEGIN
  CREATE TEMP TABLE _priv_rm ON COMMIT DROP AS
  SELECT
    gi.id AS inventory_id,
    gi.employee_id,
    gi.item_name,
    gi.source_type,
    s.id AS shop_item_id,
    -- Prefer pre-V191 price from backup; else known historical map; else half of current if looks post-V191.
    COALESCE(
      b.old_value,
      CASE s.name
        WHEN 'Выходной по желанию' THEN 6000
        WHEN 'Приоритет в расписании' THEN 4500
        WHEN 'Обед от компании' THEN 900
        WHEN 'Доп. спин Колеса' THEN 600
        ELSE NULL
      END,
      CASE WHEN s.price_runes % 2 = 0 THEN s.price_runes / 2 ELSE s.price_runes END
    ) AS unit_cost
  FROM gamification_inventory gi
  JOIN gamification_shop_items s ON s.name = gi.item_name
  LEFT JOIN gamification_economy_backup_v191 b
    ON b.table_name = 'shop' AND b.row_id = s.id
  WHERE gi.item_name IN (
    'Выходной по желанию',
    'Приоритет в расписании',
    'Обед от компании',
    'Доп. спин Колеса'
  );

  SELECT COUNT(*) INTO n FROM _priv_rm;
  IF n = 0 THEN
    RAISE NOTICE 'V514: nothing to remove';
  ELSE
    FOR r IN SELECT * FROM _priv_rm ORDER BY inventory_id LOOP
      IF EXISTS (
        SELECT 1 FROM gamification_currency_ledger
        WHERE operation = 'admin_grant'
          AND reference_type = 'inventory'
          AND reference_id = r.inventory_id
          AND note LIKE 'privilege_prize_removal_x3%'
      ) THEN
        CONTINUE;
      END IF;

      cost := r.unit_cost;
      IF cost IS NULL OR cost <= 0 THEN
        RAISE EXCEPTION 'V514: no unit cost for inv % (%)', r.inventory_id, r.item_name;
      END IF;

      INSERT INTO gamification_wallets (employee_id, currency, balance)
      VALUES (r.employee_id, 'runes', 0)
      ON CONFLICT (employee_id, currency) DO NOTHING;

      UPDATE gamification_wallets
      SET balance = balance + (cost * 3), updated_at = NOW()
      WHERE employee_id = r.employee_id AND currency = 'runes'
      RETURNING balance INTO new_bal;

      INSERT INTO gamification_currency_ledger (
        employee_id, currency, amount, balance_after,
        operation, reference_id, reference_type, note
      ) VALUES (
        r.employee_id, 'runes', cost * 3, new_bal,
        'admin_grant', r.inventory_id, 'inventory',
        format(
          'privilege_prize_removal_x3_2026-11-23: удаление «%s» (inv #%s, %s), компенсация ×3 от %s рун',
          r.item_name, r.inventory_id, r.source_type, cost
        )
      );
    END LOOP;

    DELETE FROM gamification_fulfillment
    WHERE inventory_id IN (SELECT inventory_id FROM _priv_rm);

    DELETE FROM gamification_inventory
    WHERE id IN (SELECT inventory_id FROM _priv_rm);
  END IF;

  UPDATE gamification_shop_items
  SET is_active = false
  WHERE name IN (
    'Выходной по желанию',
    'Приоритет в расписании',
    'Обед от компании',
    'Доп. спин Колеса'
  );

  UPDATE gamification_prizes p
  SET is_active = false
  WHERE p.name IN (
    'Выходной по желанию',
    'Приоритет в расписании',
    'Обед от компании',
    'Доп. спин Колеса'
  )
  OR (p.prize_type = 'shop_item' AND p.value IN (
    SELECT id FROM gamification_shop_items
    WHERE name IN (
      'Выходной по желанию',
      'Приоритет в расписании',
      'Обед от компании',
      'Доп. спин Колеса'
    )
  ));
END $$;
