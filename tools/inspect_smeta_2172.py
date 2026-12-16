#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Что внутри сметы 2172: man_hours, строки A, суммы."""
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
    sql = ("SELECT coalesce(json_agg(json_build_object("
           "'params', t.rj->'asgard_smeta'->'params', "
           "'totals', t.rj->'asgard_smeta'->'totals', "
           "'aRows', (SELECT json_agg(json_build_object('code', x->>'code', 'name', x->>'name', "
           "'qty', x->>'qty', 'price', x->>'price', 'sum', x->>'sum')) "
           "FROM jsonb_array_elements(t.rj->'asgard_smeta'->'rows') x WHERE x->>'section'='A')"
           ")), '[]'::json)::text "
           "FROM (SELECT report_json AS rj FROM tender_rp_reviews WHERE tender_id=2172) t;")
    remote = "/tmp/s2172.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    data = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    for d in data:
        p = d.get("params") or {}
        print("params man_hours:", p.get("man_hours"), "| work_days:", p.get("work_days"),
              "| workers:", p.get("workers_per_shift"), "| masters:", p.get("masters_per_shift"),
              "| shifts:", p.get("shifts_per_day"))
        t = d.get("totals") or {}
        print("totals: man_hours=", t.get("man_hours"), "cost=", t.get("cost"),
              "person_shifts=", t.get("person_shifts"))
        print("\nстроки A:")
        for r in (d.get("aRows") or []):
            print(f"  {str(r.get('code')):<6} {str(r.get('name'))[:38]:<38} {r.get('qty')} × {r.get('price')} = {r.get('sum')}")
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:300])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
