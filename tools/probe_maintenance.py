#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Почему прод отдаёт «технические работы»: ищем maintenance-флаг."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

CMDS = [
    ("index отдаёт maintenance?", "curl -s http://127.0.0.1:3000/ | grep -c 'Технические работы' || echo 0"),
    ("__index.html:", "curl -s -o /dev/null -w '%{http_code} %{size_download}' http://127.0.0.1:3000/index.html"),
    ("maintenance файл?", "ls -la /var/www/asgard-crm/.maintenance 2>/dev/null || echo 'нет .maintenance'"),
    ("settings maintenance:", "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc \"SELECT key FROM settings WHERE key ILIKE '%maint%' OR key ILIKE '%техработ%' OR key ILIKE '%downtime%'\""),
    ("env MAINT:", "grep -i 'maint' /var/www/asgard-crm/.env || echo 'нет в .env'"),
    ("logs maint:", "journalctl -u asgard-crm -n 200 --no-pager | grep -i 'maint' | tail -5 || echo 'нет в логах'"),
    ("index shell версия:", "grep -o 'ASGARD_SHELL_VERSION = .[0-9.]*' /var/www/asgard-crm/public/index.html | head -1"),
]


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
    for label, cmd in CMDS:
        i, o, e = ssh.exec_command(cmd, timeout=90)
        out = o.read().decode("utf-8", "replace").strip()
        print(f"  {label:28} {out[:160]}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
