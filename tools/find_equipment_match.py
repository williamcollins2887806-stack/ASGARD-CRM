#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Есть ли в CRM установка КАМАТ / АВД / пескоструй для привязки к МТР."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

SQL = """
SELECT id || ' | ' || name || ' | ' || coalesce(purchase_price::text,'—') || ' ₽ | '
       || coalesce(useful_life_months::text,'—') || ' мес | active=' || coalesce(is_active::text,'?')
FROM equipment
WHERE is_active IS NOT FALSE
  AND (name ILIKE '%камат%' OR name ILIKE '%kamat%' OR name ILIKE '%АВД%'
       OR name ILIKE '%высокого давлен%' OR name ILIKE '%пескоструй%'
       OR name ILIKE '%Hammelmann%' OR name ILIKE '%эндоскоп%'
       OR name ILIKE '%компрессор%' OR name ILIKE '%леса%' OR name ILIKE '%огражден%')
ORDER BY name LIMIT 40;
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
    remote = "/tmp/eq.sql"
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
