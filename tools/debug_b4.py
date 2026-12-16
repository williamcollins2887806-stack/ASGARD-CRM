#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Почему B4 = 0: что в equipment_amortization и B4."""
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
           "'amort', t.rj->'asgard_smeta'->'equipment_amortization', "
           "'b4', (SELECT jsonb_agg(jsonb_build_object('code', r->>'code', 'qty', r->>'qty', "
           "       'price', r->>'price', 'sum', r->>'sum', 'override', r->>'override')) "
           "       FROM jsonb_array_elements(t.rj->'asgard_smeta'->'rows') r WHERE r->>'id'='b4'), "
           "'mtrWarehouse', (SELECT jsonb_agg(jsonb_build_object('n', m->>'name', 'src', m->>'source', "
           "       'eq', m->>'equipment_id', 'qty', m->>'qty')) "
           "       FROM jsonb_array_elements(t.rj->'asgard_smeta'->'mtr') m WHERE m->>'source'='warehouse')"
           "))::text FROM (SELECT report_json AS rj FROM tender_rp_reviews WHERE tender_id=2172) t;")
    remote = "/tmp/b4.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    print(out.read().decode("utf-8", "replace").strip()[:2500])
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:300])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
