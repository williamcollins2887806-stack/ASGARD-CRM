#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Документы тендера: список файлов и поиск ключевых слов по тексту."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402


def connect():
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
    return ssh


def q(ssh, sql, tag):
    remote = f"/tmp/{tag}.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180)
    data = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print(f"[{tag}] ERR:", e[:400])
    return data


def main() -> int:
    ssh = connect()
    # Схема tender_files — узнаём колонки, чтобы не гадать.
    cols = q(ssh, "SELECT string_agg(column_name, ', ') FROM information_schema.columns "
                  "WHERE table_name='tender_files';", "cols")
    print("tender_files:", cols, "\n")

    data = q(ssh, "SELECT coalesce(json_agg(t),'[]'::json)::text FROM ("
                  "SELECT id, file_name, file_size, mime_type FROM tender_files WHERE tender_id=2172"
                  ") t;", "files")
    files = json.loads(data or "[]")
    print(f"файлов: {len(files)}")
    for f in files:
        print(f"  [{f.get('id')}] {str(f.get('file_name'))[:70]}  {f.get('file_size')} b  {f.get('mime_type')}")

    # Ищем текст с ключевыми словами по OCR/извлечённому тексту.
    for table in ("tender_file_texts", "tender_document_texts", "tender_ocr"):
        exists = q(ssh, f"SELECT to_regclass('public.{table}') IS NOT NULL;", "ex")
        print(f"\n{table}: {exists}")
        if exists == "t":
            cnt = q(ssh, f"SELECT count(*) FROM {table};", "cnt")
            print(f"  строк: {cnt}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
