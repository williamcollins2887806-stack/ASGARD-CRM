#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Текст ТЗ 2172 построчно, без обрезки."""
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
    sql = "SELECT ocr_text FROM documents WHERE id=1923;"
    remote = "/tmp/tz.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    txt = out.read().decode("utf-8", "replace")
    lines = [l.strip() for l in txt.splitlines()]
    for i, l in enumerate(lines):
        if l:
            print(f"{i:4d}| {l}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
