#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Почему на #2172 263 чел·ч: разбор полей позиции и пересчёт."""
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
    sql = (
        "SELECT coalesce(json_agg(json_build_object("
        "'tid', tender_id, 'pos', report_json->'dv_positions', "
        "'crew', report_json->'analysis_crew')), '[]'::json)::text "
        "FROM tender_rp_reviews WHERE tender_id = 2172"
    )
    remote = "/tmp/p2172.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    rows = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    for row in rows:
        print("=== #2172 позиции ===")
        pos = row.get("pos") or []
        if isinstance(pos, str):
            pos = json.loads(pos)
        for p in pos:
            print(json.dumps(p, ensure_ascii=False, indent=1)[:1800])
            print()
        print("=== бригада ===")
        print(json.dumps(row.get("crew"), ensure_ascii=False, indent=1)[:1200])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
