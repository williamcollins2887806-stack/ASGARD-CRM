#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка чек-листов очереди: что заполнено, где пусто."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

SQL = r"""
SELECT t.id,
       (SELECT count(*) FROM jsonb_object_keys(coalesce(c.answers::jsonb, '{}'::jsonb))) AS answered,
       coalesce(jsonb_typeof(c.free_answers::jsonb), 'none') AS free_type,
       to_char(c.updated_at,'DD.MM HH24:MI') AS upd
  FROM tenders t
  LEFT JOIN tender_analysis_checklists c ON c.tender_id = t.id
 WHERE t.id IN (2168,2181,2190,2183,2189,2184,2176,2172,2187,2170)
 ORDER BY t.id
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
    with ssh.open_sftp() as sftp:
        with sftp.open("/tmp/cl.sql", "w") as f:
            f.write(SQL)
    _, out, err = ssh.exec_command(
        "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -AF ' | ' -P pager=off -f /tmp/cl.sql; rm -f /tmp/cl.sql",
        timeout=120)
    print(out.read().decode("utf-8", "replace"))
    e = err.read().decode("utf-8", "replace")
    if e.strip():
        print("ERR:", e[:300])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
