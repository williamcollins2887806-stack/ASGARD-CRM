#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка: у каких МТР реально нет цены и почему."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]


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
        "SELECT coalesce(json_agg(json_build_object('tid', tender_id, 'mtr', report_json->'asgard_smeta'->'mtr')), '[]'::json)::text "
        f"FROM tender_rp_reviews WHERE tender_id IN ({','.join(str(i) for i in IDS)})"
    )
    remote = "/tmp/mtr_check.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180)
    rows = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")

    total = priced = 0
    for row in sorted(rows, key=lambda r: r.get("tid") or 0):
        mtr = row.get("mtr") or []
        if isinstance(mtr, str):
            mtr = json.loads(mtr or "[]")
        print(f"\n#{row['tid']} · МТР {len(mtr)}")
        for m in mtr:
            total += 1
            price = m.get("price")
            src = m.get("source") or "—"
            psrc = m.get("price_source") or "—"
            ok = bool(price) and float(price) > 0
            if ok:
                priced += 1
            mark = "" if ok or src in ("customer", "warehouse") else "  ← НЕТ ЦЕНЫ"
            print(f"  {str(m.get('name'))[:42]:<42} {m.get('qty')} {str(m.get('unit') or ''):<7} "
                  f"{price if price else '—':>10} [{src}/{psrc}]{mark}")
            if m.get("price_note"):
                print(f"      ↳ {str(m['price_note'])[:90]}")
    print(f"\nвсего {total} · с ценой {priced}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
