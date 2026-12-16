#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Что в документах #2172: есть ли магнетит / характер отложений."""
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
        "'tid', t.id, 'title', t.title, 'customer', t.customer_name, "
        "'files', (SELECT coalesce(json_agg(json_build_object('name', f.file_name, 'id', f.id)), '[]'::json) "
        "FROM tender_files f WHERE f.tender_id = t.id))), '[]'::json)::text "
        "FROM tenders t WHERE t.id = 2172"
    )
    remote = "/tmp/d2172.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    data = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:400])
    print(data[:3000])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
