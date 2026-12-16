#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2181: почему смета платит 337 ч при 421 по нормам."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

SQL = """
SELECT jsonb_pretty(jsonb_build_object(
  'params_days',  t.rj->'asgard_smeta'->'params'->>'work_days',
  'params_shifts',t.rj->'asgard_smeta'->'params'->>'shifts_per_day',
  'params_mh',    t.rj->'asgard_smeta'->'params'->>'man_hours',
  'totals_psh',   t.rj->'asgard_smeta'->'totals'->>'person_shifts',
  'totals_mh',    t.rj->'asgard_smeta'->'totals'->>'man_hours',
  'crew',         t.rj->'asgard_smeta'->'crew',
  'analysis',     t.rj->'analysis_crew',
  'a_rows',       (SELECT jsonb_agg(jsonb_build_object('code', r->>'code', 'name', r->>'name',
                            'qty', r->>'qty', 'price', r->>'price'))
                   FROM jsonb_array_elements(t.rj->'asgard_smeta'->'rows') r WHERE r->>'section'='A' AND r->>'kind'='line')
))::text
FROM (SELECT report_json rj FROM tender_rp_reviews WHERE tender_id = 2181) t;
"""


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
    remote = "/tmp/d2181.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(SQL)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    print(out.read().decode("utf-8", "replace").strip()[:3000])
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:300])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
