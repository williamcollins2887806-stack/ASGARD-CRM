#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Быстрый снимок: последние сообщения беседы 1280 + последние строки лога OCR."""
from __future__ import annotations

import shlex
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def main() -> int:
    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=30)
    try:
        sql = (
            "SELECT id, role, left(replace(content, E'\\n', ' '), 220), "
            "jsonb_array_length(COALESCE(metadata->'files', '[]'::jsonb)) AS files "
            "FROM mimir_messages WHERE conversation_id = 1280 ORDER BY id DESC LIMIT 4"
        )
        cmd = "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -Atc " + shlex.quote(sql)
        _i, o, e = ssh.exec_command(cmd, timeout=60)
        print(o.read().decode("utf-8", "replace"))
        _i, o, e = ssh.exec_command(
            "journalctl -u asgard-crm --since '6 minutes ago' --no-pager | grep -Ei 'OCR:pdfPath|page 1[0-9]:|кэш хода|повторное|Unhandled|ReferenceError|send_file' | tail -8",
            timeout=60,
        )
        print("--- LOG ---")
        print(o.read().decode("utf-8", "replace"))
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
