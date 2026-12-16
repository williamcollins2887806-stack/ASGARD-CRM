#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Откуда в смете 2172 один слесарь: сравнение crew и analysis_crew."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

SQL = """
SELECT jsonb_pretty(jsonb_build_object(
  'est_crew',       t.rj->'asgard_smeta'->'crew',
  'est_works',      t.rj->'asgard_smeta'->'works',
  'analysis_crew',  t.rj->'analysis_crew',
  'positions',      (SELECT jsonb_agg(jsonb_build_object(
                       'n', p->>'name', 'mh', p->>'mh', 'days', p->>'days',
                       'cs', p->>'crew_size', 'cd', p->>'crew_days'))
                     FROM jsonb_array_elements(t.rj->'dv_positions') p)
))::text
FROM (SELECT report_json AS rj FROM tender_rp_reviews WHERE tender_id = 2172) t;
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
    remote = "/tmp/c2172b.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(SQL)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    print(out.read().decode("utf-8", "replace").strip()[:4000])
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:400])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
