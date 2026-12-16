#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Точечная проверка категории по одному тендеру: ищем конкретные признаки.

Нужен, когда общий пробник дал ложное срабатывание: у 2176 «warehouse»
сработал на фразе «не на территории подрядчика», хотя речь о факельном
оголовке — это высотные работы на объекте заказчика.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

TID = int(sys.argv[1]) if len(sys.argv) > 1 else 2176

NEEDLES = [
    "факел", "оголовок", "высот", "вышк", "лестниц", "площадк обсл",
    "температур", "газ", "сероводород", "взрыво", "пропуск", "территор"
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

    sql = (
        "SELECT coalesce(json_agg(json_build_object('name', original_name, 'l', length(ocr_text))), '[]'::json)::text "
        f"FROM documents WHERE tender_id = {TID} AND ocr_text IS NOT NULL"
    )
    remote = "/tmp/probe_one.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120
    )
    docs = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    print(f"документов с текстом: {len(docs)}")
    for d in docs[:12]:
        print(f"  {str(d.get('l')):>7}  {d.get('name')}")

    # Контекст по ключевым словам — короткими кусками.
    conds = " OR ".join([f"ocr_text ILIKE '%{n}%'" for n in NEEDLES])
    sql2 = (
        "SELECT coalesce(json_agg(json_build_object('name', original_name, 'txt', left(ocr_text, 900))), '[]'::json)::text "
        f"FROM documents WHERE tender_id = {TID} AND ocr_text IS NOT NULL AND ({conds}) LIMIT 4"
    )
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql2)
    _, out2, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120
    )
    hits = json.loads(out2.read().decode("utf-8", "replace").strip() or "[]")
    for h in hits:
        txt = (h.get("txt") or "").lower().replace("\n", " ")
        print(f"\n--- {h.get('name')}")
        for n in NEEDLES:
            for m in list(re.finditer(n, txt))[:2]:
                s = max(0, m.start() - 60)
                print(f"  [{n}] …{txt[s:m.end() + 60]}…")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
