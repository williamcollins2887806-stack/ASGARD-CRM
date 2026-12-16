#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Ищем документы тендера и упоминания магнетита/отложений по 2172."""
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

    def run(sql, tag):
        remote = f"/tmp/{tag}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180)
        d = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{tag}] ERR:", e[:300])
        return d

    print("== колонки documents ==")
    print(run("SELECT string_agg(column_name, ',' ORDER BY ordinal_position) "
              "FROM information_schema.columns WHERE table_name='documents';", "dcols")[:1200])

    print("\n== документы 2172 ==")
    d = run("SELECT coalesce(json_agg(x),'[]'::json)::text FROM ("
            "SELECT id, file_name, mime_type, file_size FROM documents "
            "WHERE tender_id=2172 LIMIT 40) x;", "dlist")
    print(d[:2500])

    print("\n== упоминания магнетита в тексте документов 2172 ==")
    for tbl in ("document_texts", "document_ocr_text", "documents_text"):
        ex = run(f"SELECT to_regclass('public.{tbl}') IS NOT NULL;", "ex")
        if ex == "t":
            print(f"{tbl}: есть")

    print("\n== поиск по report_json 2172 ==")
    print(run("SELECT coalesce(substring(report_json::text from '.{0,200}агнетит.{0,200}'), '—') "
              "FROM tender_rp_reviews WHERE tender_id=2172;", "mag"))
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
