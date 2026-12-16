#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Текст ТЗ 2181: арматура, фланцы, поставка, вес — контекстом по строкам."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

KEYWORDS = ("задвижк", "фланц", "сварк", "приварк", "поставк", "масса", "вес ",
            "800", "запорн", "арматур", "смесител", "такелаж", "кран")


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
    # Берём самые содержательные: ТЗ (30k) и большой документ (55k).
    sql = ("SELECT coalesce(json_agg(json_build_object('id', d.id, 'name', d.original_name, "
           "'txt', d.ocr_text)), '[]'::json)::text "
           "FROM (SELECT id, original_name, ocr_text FROM documents "
           "WHERE tender_id=2181 AND id IN (2016, 2021, 2022) ORDER BY id) d;")
    remote = "/tmp/tz2181.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180)
    docs = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    for d in docs:
        print(f"\n{'=' * 72}\n[{d['id']}] {d['name']}\n{'=' * 72}")
        lines = str(d.get("txt") or "").splitlines()
        shown = 0
        for i, ln in enumerate(lines):
            low = ln.lower()
            if any(k in low for k in KEYWORDS) and len(ln.strip()) > 12:
                print(f"{i:4d}| {ln.strip()[:190]}")
                shown += 1
                if shown >= 40:
                    print("  ... (обрезано)")
                    break
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
