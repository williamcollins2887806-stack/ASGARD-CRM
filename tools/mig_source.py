#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Допустимые значения migrations.source + запись V508."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

NAME = "V508__work_norms_pump_transport_demount.sql"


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
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=90)
        d = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{tag}] ERR:", e[:400])
        return d

    print("== constraints ==")
    print(q("SELECT pg_get_constraintdef(oid) FROM pg_constraint "
            "WHERE conrelid='migrations'::regclass AND contype='c';", "c"))

    print("\n== уже записан V508? ==")
    print(q(f"SELECT coalesce(name,'—') || ' | ' || coalesce(source,'—') FROM migrations "
            f"WHERE name = '{NAME}';", "e"))

    print("\n== последние записи ==")
    print(q("SELECT name || ' | ' || coalesce(source,'—') || ' | ' || coalesce(applied_by,'—') "
            "FROM migrations ORDER BY id DESC LIMIT 5;", "l"))
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
