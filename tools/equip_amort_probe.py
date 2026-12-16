#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Есть ли амортизация оборудования в справочнике и как она попадает в смету."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402


def main() -> int:
    key = None
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25, banner_timeout=25, auth_timeout=25)

    def q(sql, tag):
        remote = f"/tmp/{tag}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
        d = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{tag}] ERR:", e[:400])
        return d

    print("== таблицы оборудования ==")
    print(q("SELECT string_agg(table_name, ', ') FROM information_schema.tables "
            "WHERE table_schema='public' AND (table_name LIKE '%equipment%' OR table_name LIKE '%amort%');", "t"))
    print("\n== колонки equipment ==")
    print(q("SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns "
            "WHERE table_name='equipment';", "c"))
    print("\n== sample склад 2168 (МТР source=warehouse) ==")
    d = q("SELECT coalesce(json_agg(json_build_object('name', m->>'name', 'qty', m->>'qty', "
          "'price', m->>'price', 'src', m->>'source', 'eqid', m->>'equipment_id')), '[]'::json)::text "
          "FROM tender_rp_reviews, jsonb_array_elements(report_json->'asgard_smeta'->'mtr') m "
          "WHERE tender_id=2168;", "w")
    for x in json.loads(d or "[]"):
        print(f"  {str(x.get('name'))[:44]:<44} qty={x.get('qty')} price={x.get('price')} src={x.get('src')} eq={x.get('eqid')}")
    print("\n== B4/B5 в смете 2168 ==")
    d = q("SELECT coalesce(json_agg(json_build_object('code', r->>'code', 'name', r->>'name', "
          "'qty', r->>'qty', 'price', r->>'price', 'sum', r->>'sum')), '[]'::json)::text "
          "FROM tender_rp_reviews, jsonb_array_elements(report_json->'asgard_smeta'->'rows') r "
          "WHERE tender_id=2168 AND r->>'section'='B';", "b")
    for x in json.loads(d or "[]"):
        print(f"  {x.get('code')} {str(x.get('name'))[:50]:<50} {x.get('qty')} × {x.get('price')} = {x.get('sum')}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
