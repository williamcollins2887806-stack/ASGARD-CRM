#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Разбор #2170 и #2172: работы, часы, откуда состав бригады."""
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
    sql = ("SELECT jsonb_pretty(jsonb_build_object("
           "'tid', tender_id, "
           "'positions', report_json->'dv_positions', "
           "'crew', report_json->'analysis_crew', "
           "'params', report_json->'asgard_smeta'->'params', "
           "'visited', report_json->'visit_plan'"
           "))::text FROM tender_rp_reviews WHERE tender_id IN (2170, 2172) ORDER BY tender_id")
    remote = "/tmp/two.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    raw = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:400])
    print(raw[:9000])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
