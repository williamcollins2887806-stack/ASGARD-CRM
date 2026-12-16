#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Позиции 2170 и 2172: что за работы, объёмы, нормы, часы."""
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
    sql = ("SELECT coalesce(json_agg(json_build_object('tid', t.tender_id, "
           "'pos', t.report_json->'dv_positions') ORDER BY t.tender_id), '[]'::json)::text "
           "FROM (SELECT tender_id, report_json FROM tender_rp_reviews "
           "WHERE tender_id IN (2170,2172)) t")
    remote = "/tmp/pos.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
    data = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    for d in data:
        print(f"\n{'=' * 70}\n#{d['tid']}")
        for i, p in enumerate(d.get("pos") or [], start=1):
            print(f"\n  [{i}] {p.get('name')}")
            print(f"      объём: {p.get('volume')} {p.get('unit')}  ·  mh={p.get('mh')}  ·  "
                  f"дней={p.get('days')}  ·  people={p.get('people')}")
            print(f"      норма: {p.get('norm_code')}  ·  mode={p.get('labor_mode')}  ·  "
                  f"cat={p.get('category_code')}/{p.get('method_code')}")
            for k in ("fouling", "diameter_mm", "tube_length_mm", "period", "tech_equip", "norm_note"):
                if p.get(k):
                    print(f"      {k}: {str(p[k])[:120]}")
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:300])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
