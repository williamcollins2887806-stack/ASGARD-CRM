#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""methods_json и input_schema_json категории vessels/mount — чтобы добавить методы."""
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
    sql = ("SELECT coalesce(json_agg(json_build_object('code', code, 'title', title, "
           "'methods', methods_json, 'schema', input_schema_json)), '[]'::json)::text "
           "FROM work_norm_categories WHERE code IN ('vessels','mount','tubes');")
    remote = "/tmp/mj.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    data = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    for c in data:
        print("=" * 60)
        print(c["code"], "—", c["title"])
        print("methods:", json.dumps(c.get("methods"), ensure_ascii=False, indent=1)[:1200])
        print("schema:", json.dumps(c.get("schema"), ensure_ascii=False)[:600])
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:300])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
