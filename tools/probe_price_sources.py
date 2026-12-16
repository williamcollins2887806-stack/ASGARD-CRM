#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Ищет цены по позициям МТР 8 тендеров в реальных источниках CRM.

Приоритет (по канону проекта — не выдумывать цены):
  1. v_last_price_by_product — последняя закупочная цена по товару.
  2. work_norm_chemistry     — цены химии из норм-каталога (₽/кг).
  3. price_records           — история цен.

Ничего не пишем: только показываем, что нашли, чтобы цена в смете была
обоснована фактом, а не догадкой.
"""
from __future__ import annotations

import json
import re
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

    def q(sql, tag):
        remote = f"/tmp/{tag}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180
        )
        o = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"  [{tag}] ERR:", e[:250])
        return o

    # Структура источников
    print("— структура источников —")
    for t in ("v_last_price_by_product", "work_norm_chemistry", "price_records"):
        cols = q(
            "SELECT coalesce(json_agg(column_name ORDER BY ordinal_position), '[]'::json)::text "
            f"FROM information_schema.columns WHERE table_name = '{t}'",
            f"cols_{t}"
        )
        n = q(f"SELECT count(*) FROM {t}", f"cnt_{t}")
        print(f"  {t}: {n} строк, колонки {json.loads(cols or '[]')}")

    # Химия с ценами — самый вероятный источник для реагентов.
    chem = q(
        "SELECT coalesce(json_agg(json_build_object('name', name, 'price', price_kg, 'unit', unit)), '[]'::json)::text "
        "FROM (SELECT * FROM work_norm_chemistry WHERE price_kg IS NOT NULL LIMIT 25) s",
        "chem"
    )
    try:
        ch = json.loads(chem or "[]")
    except Exception:
        ch = []
    print(f"\n— химия с ценой: {len(ch)} —")
    for c in ch:
        print(f"  {str(c.get('name'))[:52]:<52} {c.get('price')} ₽/{c.get('unit') or 'кг'}")

    # Последние цены по товарам — что вообще есть в истории закупок.
    lp = q(
        "SELECT coalesce(json_agg(json_build_object('product', product_name, 'price', last_price)), '[]'::json)::text "
        "FROM (SELECT * FROM v_last_price_by_product WHERE last_price IS NOT NULL LIMIT 25) s",
        "lastprice"
    )
    try:
        lps = json.loads(lp or "[]")
    except Exception:
        lps = []
    print(f"\n— последние закупочные цены: {len(lps)} —")
    for p in lps:
        print(f"  {str(p.get('product'))[:52]:<52} {p.get('price')} ₽")

    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
