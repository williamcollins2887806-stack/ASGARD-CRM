#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2181: фрагменты документов про арматуру — фланец/сварка, чья поставка, вес."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

PATTERNS = [
    ("фланец/сварка", r"(фланц|сварк|приварк|фланцев\w*|сварн\w*)"),
    ("поставка", r"(поставк|заказчик\w*\s+постав|давальческ|снабжен)"),
    ("вес/масса", r"(масс\w*\s+\w*\s*кг|вес\w*\s+\w*\s*кг|\d+\s*кг)"),
    ("ДУ800", r"(ДУ\s*800|Ду\s*800|DN\s*800|800\s*мм)"),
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

    docs_sql = ("SELECT coalesce(json_agg(json_build_object('id', d.id, 'name', d.original_name, "
                "'len', length(coalesce(d.ocr_text,'')))), '[]'::json)::text "
                "FROM (SELECT id, original_name, ocr_text FROM documents "
                "WHERE tender_id=2181 ORDER BY id) d;")
    remote = "/tmp/d1.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(docs_sql)
    _, out, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    docs = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    print("=== документы 2181 ===")
    for x in docs:
        print(f"  [{x.get('id')}] {str(x.get('name'))[:62]} ocr={x.get('len')}")

    for label, pat in PATTERNS:
        print(f"\n{'=' * 70}\n=== {label} ===")
        sql = ("SELECT coalesce(json_agg(json_build_object('id', d.id, 'name', d.original_name, "
               "'frag', substring(d.ocr_text from '.{0,180}" + pat.replace("'", "''")
               + ".{0,180}'))), '[]'::json)::text "
               "FROM (SELECT id, original_name, ocr_text FROM documents WHERE tender_id=2181) d "
               "WHERE d.ocr_text ~* '" + pat.replace("'", "''") + "' LIMIT 4;")
        remote = f"/tmp/d_{label[:6]}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
        d = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print("  ERR:", e[:200])
            continue
        for x in json.loads(d or "[]"):
            print(f"  [{x.get('id')}] {str(x.get('name'))[:44]}")
            print("     ...", str(x.get("frag")).replace("\n", " ")[:280])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
