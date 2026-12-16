#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Создать на проде отсутствующие позиции Face Kit."""
from __future__ import annotations

import hashlib
import json
import sys
import uuid
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from osv01_vs_equipment_reconcile import ssh_connect, ssh_psql, sql_literal, sql_num  # noqa: E402

MISS = Path(__file__).resolve().parents[1] / "tests" / "reports" / "FACEKIT-VS-CRM.json"


def model_key(name: str) -> str:
    dig = hashlib.sha1(name.lower().encode("utf-8")).hexdigest()[:16]
    return f"facekit_{dig}"


def main() -> int:
    report = json.loads(MISS.read_text(encoding="utf-8"))
    rows = report.get("missing_rows") or []
    # skip ultra-generic single tokens unless branded
    skip = {"ушм", "пш10", "пш 10б"}
    to_create = []
    for r in rows:
        n = (r.get("name") or "").strip()
        if not n or n.lower() in skip:
            continue
        to_create.append(r)
    print(f"to_create: {len(to_create)} (skipped generic: {len(rows)-len(to_create)})")

    stmts = [
        "BEGIN;",
        """
DO $$
DECLARE
  actor_id INT;
  wh_id INT;
  qr UUID;
BEGIN
  SELECT id INTO actor_id FROM users WHERE role='ADMIN' AND coalesce(is_active,true) ORDER BY id LIMIT 1;
  IF actor_id IS NULL THEN SELECT id INTO actor_id FROM users ORDER BY id LIMIT 1; END IF;
  SELECT id INTO wh_id FROM warehouses WHERE is_main IS TRUE LIMIT 1;
""",
    ]
    for r in to_create:
        name = r["name"]
        key = model_key(name)
        short = name if len(name) <= 72 else name[:69] + "…"
        inv = f"FK-{uuid.uuid4().hex[:10].upper()}"
        qty = 1
        try:
            qty = max(1, int(float(r.get("qty") or 1)))
        except Exception:
            qty = 1
        desc = (
            f"{short} — позиция из реестра Face Kit. "
            f"Категория: {r.get('category') or '—'}. "
            f"Серийный/бирка: {r.get('serial') or '—'}. "
            f"Карточка создана для привязки паспорта оборудования."
        )
        attrs = {
            "facekit_import": True,
            "full_name": name,
            "short_name": short,
            "facekit_id": r.get("facekit_id"),
            "facekit_serial": r.get("serial"),
            "facekit_category": r.get("category"),
            "description_ai": desc,
            "desc_source": "facekit",
        }
        attrs_json = json.dumps(attrs, ensure_ascii=False).replace("'", "''")
        stmts.append(
            f"""
  INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
  VALUES ({sql_literal(key)}, {sql_literal(short)}, {sql_literal(name[:240])}, 'ready', NOW())
  ON CONFLICT (key) DO UPDATE SET title=EXCLUDED.title, updated_at=NOW();

  qr := gen_random_uuid();
  INSERT INTO equipment (
    name, inventory_number, qr_uuid, qr_code, serial_number, brand,
    quantity, unit, status, warehouse_id, condition, notes, attrs,
    market_card_key, created_by, created_at, updated_at
  ) VALUES (
    {sql_literal(short)}, {sql_literal(inv)}, qr, qr::text,
    {sql_literal(str(r.get('serial') or '') or None)},
    {sql_literal(r.get('brand'))},
    {qty}, 'шт', 'on_warehouse', wh_id, 'good',
    {sql_literal(f"Импорт Face Kit id={r.get('facekit_id')}")},
    '{attrs_json}'::jsonb, {sql_literal(key)}, actor_id, NOW(), NOW()
  );
"""
        )
    stmts.append("END $$;")
    stmts.append("COMMIT;")
    sql = "\n".join(stmts)
    out = Path(__file__).resolve().parents[1] / "tests" / "reports" / "FACEKIT-CREATE.apply.sql"
    out.write_text(sql, encoding="utf-8")

    ssh = ssh_connect()
    try:
        with ssh.open_sftp() as sftp:
            with sftp.open("/tmp/facekit_create.sql", "w") as f:
                f.write(sql)
        _, o, e = ssh.exec_command(
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f /tmp/facekit_create.sql",
            timeout=120,
        )
        print(o.read().decode("utf-8", "replace")[-1500:])
        err = e.read().decode("utf-8", "replace")
        if err.strip():
            print("ERR", err[:2000])
        print(
            ssh_psql(
                ssh,
                "SELECT count(*)::text FROM equipment WHERE attrs->>'facekit_import'='true' AND deleted_at IS NULL;",
                "v",
            )
        )
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
