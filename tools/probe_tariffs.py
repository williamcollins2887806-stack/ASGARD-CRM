#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Что реально в field_tariff_grid на проде: ставки по категориям."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

SQL = (
    "SELECT coalesce(json_agg(json_build_object("
    "'cat', category, 'name', position_name, 'pts', points, 'rate', rate_per_shift) ORDER BY category, points), "
    "'[]'::json)::text FROM field_tariff_grid "
    "WHERE is_active = true AND category IN ('ground','ground_hard','mlsp','warehouse') "
    "AND (position_name ILIKE 'Слесарь%' OR position_name ILIKE 'Мастер%')"
)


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
    remote = "/tmp/tariff.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(SQL)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120
    )
    data = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace")
    if e.strip():
        print("ERR:", e[:300])
    rows = json.loads(data or "[]")
    by_cat = {}
    for r in rows:
        by_cat.setdefault(r["cat"], []).append(r)
    for cat, items in by_cat.items():
        print(f"\n{cat} ({len(items)} строк):")
        for it in items[:8]:
            print(f"  {it['pts']:>3} б  {it['rate']:>8} ₽  {it['name']}")
    # Ставка, которую возьмёт мой site-rates: «полный функционал» иначе первая.
    print("\nчто возьмёт просчёт:")
    for cat, items in by_cat.items():
        w = next((x for x in items if "полный функционал" in x["name"].lower()), None) or items[0]
        m = next((x for x in items if x["name"].lower().startswith("мастер ответственный")), None) \
            or next((x for x in items if x["name"].lower().startswith("мастер")), None)
        print(f"  {cat}: слесарь {w['rate']} ₽ ({w['name'][:40]}), мастер "
              f"{(m['rate'] if m else '—')} ₽")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
