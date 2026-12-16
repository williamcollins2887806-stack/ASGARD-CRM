#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Добить карточки ОСВ-01 в маркетплейсе: уникальный key, описание/фото в очередь AI.

Usage:
  python tools/osv01_enrich_market_cards.py --dry-run
  python tools/osv01_enrich_market_cards.py --apply
  python tools/osv01_enrich_market_cards.py --apply --also-create-missing
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import uuid
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402
from osv01_vs_equipment_reconcile import (  # noqa: E402
    normalize_name,
    parse_osv,
    ssh_connect,
    ssh_psql,
    sql_literal,
    sql_num,
)

REPORT = Path(__file__).resolve().parents[1] / "tests" / "reports" / "OSV01-EQUIPMENT-RECONCILE.json"


def slug_key(name: str) -> str:
    base = normalize_name(name)
    digest = hashlib.sha1(base.encode("utf-8")).hexdigest()[:14]
    # короткий читаемый хвост
    tail = re.sub(r"[^a-z0-9а-я]+", "_", base)[:28].strip("_")
    if not tail:
        tail = "item"
    return f"osv01_{tail}_{digest}"


def build_sql(also_create_missing: bool, xlsx: str | None) -> tuple[str, dict]:
    meta = {"create": [], "rekey_groups": 0}

    stmts = ["BEGIN;"]
    stmts.append(
        """
DO $$
DECLARE
  actor_id INT;
  wh_id INT;
  eq_id INT;
  qr UUID;
  r RECORD;
  k TEXT;
  t TEXT;
BEGIN
  SELECT id INTO actor_id FROM users WHERE role='ADMIN' AND COALESCE(is_active,true) ORDER BY id LIMIT 1;
  IF actor_id IS NULL THEN SELECT id INTO actor_id FROM users ORDER BY id LIMIT 1; END IF;
  SELECT id INTO wh_id FROM warehouses WHERE is_main IS TRUE LIMIT 1;
"""
    )

    if also_create_missing and REPORT.exists():
        report = json.loads(REPORT.read_text(encoding="utf-8"))
        # только auto=False weak + missing — создаём то, чего точно нет
        for item in report.get("to_create") or []:
            name = item["name"]
            price = item["price"]
            key = slug_key(name)
            title = name[:180]
            inv = f"OSV01-{uuid.uuid4().hex[:10].upper()}"
            notes = f"Импорт из ОСВ 01; book={price}"
            meta["create"].append({"name": name, "price": price, "key": key})
            stmts.append(
                f"""
  -- create: {title.replace("'", "''")[:80]}
  INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
  VALUES ({sql_literal(key)}, {sql_literal(title)}, {sql_literal(title)}, 'pending_photo', NOW())
  ON CONFLICT (key) DO UPDATE SET title=EXCLUDED.title, prompt_hint=EXCLUDED.prompt_hint, updated_at=NOW();

  qr := gen_random_uuid();
  INSERT INTO equipment (
    name, inventory_number, qr_uuid, qr_code,
    purchase_price, book_value, quantity, unit,
    status, warehouse_id, condition, notes, attrs,
    market_card_key, created_by, created_at, updated_at
  ) VALUES (
    {sql_literal(name)}, {sql_literal(inv)}, qr, qr::text,
    {sql_num(price)}, {sql_num(price)}, 1, 'шт',
    'on_warehouse', wh_id, 'good', {sql_literal(notes)},
    jsonb_build_object('osv01_import', true, 'osv01_price', {sql_num(price)}, 'osv01_name', {sql_literal(name)}),
    {sql_literal(key)}, actor_id, NOW(), NOW()
  ) RETURNING id INTO eq_id;

  INSERT INTO market_ai_jobs(entity_type, entity_id, archetype_key, job_type, status, payload, next_run_at)
  VALUES ('equipment', eq_id, {sql_literal(key)}, 'description', 'pending',
          jsonb_build_object('source','osv01'), NOW());
  INSERT INTO market_ai_jobs(entity_type, archetype_key, job_type, status, payload, next_run_at)
  VALUES ('archetype', {sql_literal(key)}, 'photo', 'pending',
          jsonb_build_object('source','osv01','equipment_id', eq_id), NOW());
"""
            )

    # Re-key osv01 imports stuck on fallback / empty, group by normalized name via Python-side map
    # We'll load names from report matched_rows where equipment has osv names, or from DB in SQL loop.
    stmts.append(
        """
  -- Переназначение ключей для osv01_import с fallback_equipment / пустым key
  FOR r IN
    SELECT e.id, e.name,
           COALESCE(NULLIF(btrim(e.market_card_key),''), '') AS mkey,
           NULLIF(btrim(COALESCE(e.attrs->>'description_ai','')),'') AS descr,
           NULLIF(btrim(COALESCE(e.photo_url,'')),'') AS photo
    FROM equipment e
    WHERE e.deleted_at IS NULL
      AND e.attrs->>'osv01_import' = 'true'
  LOOP
    k := 'osv01_' || substr(md5(lower(regexp_replace(r.name, '\\s+', ' ', 'g'))), 1, 14)
         || '_' || substr(regexp_replace(lower(r.name), '[^0-9a-zа-я]+', '_', 'g'), 1, 24);
    k := regexp_replace(k, '_+', '_', 'g');
    k := trim(both '_' from k);
    IF length(k) > 80 THEN k := left(k, 80); END IF;
    t := left(r.name, 180);

    IF r.mkey = '' OR r.mkey = 'fallback_equipment' OR r.mkey LIKE 'fallback_%' THEN
      INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
      VALUES (k, t, t, 'pending_photo', NOW())
      ON CONFLICT (key) DO UPDATE SET
        title = COALESCE(NULLIF(EXCLUDED.title,''), market_card_archetypes.title),
        prompt_hint = COALESCE(NULLIF(EXCLUDED.prompt_hint,''), market_card_archetypes.prompt_hint),
        updated_at = NOW();

      UPDATE equipment SET
        market_card_key = k,
        -- сбрасываем общее fallback-фото, чтобы сгенерировалось своё
        photo_url = CASE
          WHEN r.mkey LIKE 'fallback_%' THEN NULL
          ELSE photo_url END,
        photo_source = CASE
          WHEN r.mkey LIKE 'fallback_%' THEN NULL
          ELSE photo_source END,
        updated_at = NOW()
      WHERE id = r.id;
    ELSE
      k := r.mkey;
    END IF;

    IF r.descr IS NULL THEN
      INSERT INTO market_ai_jobs(entity_type, entity_id, archetype_key, job_type, status, payload, next_run_at)
      SELECT 'equipment', r.id, k, 'description', 'pending',
             jsonb_build_object('source','osv01'), NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM market_ai_jobs j
        WHERE j.entity_type='equipment' AND j.entity_id=r.id AND j.job_type='description'
          AND j.status IN ('pending','running','blocked')
      );
    END IF;

    INSERT INTO market_ai_jobs(entity_type, archetype_key, job_type, status, payload, next_run_at)
    SELECT 'archetype', k, 'photo', 'pending',
           jsonb_build_object('source','osv01','equipment_id', r.id), NOW()
    WHERE NOT EXISTS (
      SELECT 1 FROM market_card_archetypes a
      WHERE a.key = k AND a.hero_photo_url IS NOT NULL AND btrim(a.hero_photo_url)<>''
        AND COALESCE(a.photo_source,'') NOT IN ('', 'placeholder')
        AND a.key NOT LIKE 'fallback_%'
    )
    AND NOT EXISTS (
      SELECT 1 FROM market_ai_jobs j
      WHERE j.entity_type='archetype' AND j.archetype_key=k AND j.job_type='photo'
        AND j.status IN ('pending','running','blocked')
    );
  END LOOP;
END $$;
"""
    )
    stmts.append("COMMIT;")
    return "\n".join(stmts), meta


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--also-create-missing", action="store_true")
    ap.add_argument("--xlsx", default=None)
    args = ap.parse_args()

    sql, meta = build_sql(args.also_create_missing, args.xlsx)
    out = Path(__file__).resolve().parents[1] / "tests" / "reports" / "OSV01-ENRICH.apply.sql"
    out.write_text(sql, encoding="utf-8")
    print(f"SQL written: {out} ({out.stat().st_size} bytes)")
    print(f"Will create: {len(meta['create'])} cards")

    if not args.apply:
        print("Dry-run. Add --apply to execute on prod.")
        return 0

    ssh = ssh_connect()
    try:
        remote = "/tmp/osv01_enrich.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, outb, errb = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f {remote}",
            timeout=300,
        )
        print(outb.read().decode("utf-8", "replace")[-2500:])
        err = errb.read().decode("utf-8", "replace")
        if err.strip():
            print("STDERR:", err[:2500])

        print("\n== verify ==")
        print(
            "import:",
            ssh_psql(ssh, "SELECT count(*) FROM equipment WHERE attrs->>'osv01_import'='true';", "v1").strip(),
        )
        print(
            "fallback left:",
            ssh_psql(
                ssh,
                "SELECT count(*) FROM equipment WHERE attrs->>'osv01_import'='true' AND coalesce(market_card_key,'') LIKE 'fallback_%';",
                "v2",
            ).strip(),
        )
        print(
            "pending jobs:",
            ssh_psql(
                ssh,
                """
SELECT job_type||':'||count(*)
FROM market_ai_jobs
WHERE status='pending' AND payload->>'source'='osv01'
GROUP BY 1 ORDER BY 1;
""",
                "v3",
            ).strip(),
        )
        print(
            "no_desc:",
            ssh_psql(
                ssh,
                """
SELECT count(*) FROM equipment
WHERE attrs->>'osv01_import'='true'
  AND (attrs->>'description_ai' IS NULL OR btrim(attrs->>'description_ai')='');
""",
                "v4",
            ).strip(),
        )
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
