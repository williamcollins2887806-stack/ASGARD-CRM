#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Состав analysis_crew по всем 8: почему рабочих стало 1."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]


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
           "'tid', tender_id, 'crew', report_json->'analysis_crew', "
           "'estCrew', report_json->'asgard_smeta'->'crew')), '[]'::json)::text "
           f"FROM tender_rp_reviews WHERE tender_id IN ({','.join(str(i) for i in IDS)})")
    remote = "/tmp/cr.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180)
    data = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    for d in sorted(data, key=lambda x: x.get("tid") or 0):
        crew = d.get("crew") or {}
        roles = crew.get("roles") or []
        signs = ", ".join(f"{r.get('role_code') or '?'}:{r.get('count')}" for r in roles)
        print(f"#{d['tid']}  days={crew.get('work_days')}  shifts={crew.get('shifts_per_day')}  "
              f"src={crew.get('source')}  roles=[{signs}]")
        est = d.get("estCrew") or []
        es = ", ".join(f"{c.get('role_code') or '?'}:{c.get('count')}" for c in est)
        print(f"        смета crew=[{es}]")
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:300])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
