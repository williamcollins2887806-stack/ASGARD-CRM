#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Документы 2172 и поиск магнетита в OCR."""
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

    d = run("SELECT coalesce(json_agg(x),'[]'::json)::text FROM ("
            "SELECT id, original_name, mime_type, size, ocr_status, "
            "length(coalesce(ocr_text,'')) AS ocr_len FROM documents "
            "WHERE tender_id=2172 ORDER BY id) x;", "dlist")
    docs = json.loads(d or "[]")
    print(f"документов: {len(docs)}")
    for x in docs:
        print(f"  [{x.get('id')}] {str(x.get('original_name'))[:60]} | {x.get('mime_type')} | {x.get('size')} b | ocr={x.get('ocr_status')} len={x.get('ocr_len')}")

    print("\n== упоминания магнетит / отложен / накип / твёрд ==")
    d = run("SELECT coalesce(json_agg(x),'[]'::json)::text FROM ("
            "SELECT id, original_name, "
            "substring(ocr_text from '.{0,120}(агнетит|тложен|акип|вёрд|верд).{0,120}') AS frag "
            "FROM documents WHERE tender_id=2172 AND ocr_text ~* '(агнетит|тложен|акип|вёрд|верд)') x;", "mag")
    mags = json.loads(d or "[]")
    print(f"найдено: {len(mags)}")
    for m in mags:
        print(f"\n[{m.get('id')}] {m.get('original_name')}")
        print("  ...", str(m.get("frag"))[:300])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
