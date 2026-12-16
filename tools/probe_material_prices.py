#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Что в CRM есть для цен на материалы: справочники, история закупок, ФССЦ.

Ищем источники, по которым можно поставить цену МТР честно — из факта,
а не «на глаз».
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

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
            print(f"  [{tag}] ERR:", e[:200])
        return o

    # 1. Таблицы, похожие на справочник материалов/цен.
    tables = q(
        "SELECT coalesce(json_agg(table_name ORDER BY table_name), '[]'::json)::text "
        "FROM information_schema.tables WHERE table_schema='public' AND ("
        "table_name ~ 'material|price|nomenclature|equipment|stock|supplier|purchase|warehouse'"
        ")",
        "tables"
    )
    tl = json.loads(tables or "[]")
    print("таблицы-кандидаты:", len(tl))
    print(" ", ", ".join(tl))

    # 2. Сколько строк в ключевых.
    for t in ("warehouse_items", "materials", "price_list", "equipment_catalog",
              "nomenclature", "purchases", "supplier_prices", "fsnb_resources"):
        if t not in tl:
            continue
        cnt = q(f"SELECT count(*) FROM {t}", f"cnt_{t}")
        print(f"  {t}: {cnt} строк")

    # 3. Норм-каталог: там есть цены материалов (work_norms_*).
    norms = q(
        "SELECT coalesce(json_agg(table_name ORDER BY table_name), '[]'::json)::text "
        "FROM information_schema.tables WHERE table_schema='public' AND table_name ~ 'work_norm'",
        "norms"
    )
    print("\nнорм-каталог:", json.loads(norms or "[]"))

    # 4. Пример: есть ли цены в work_norms_materials.
    probe = q(
        "SELECT coalesce(json_agg(json_build_object('name', name, 'price', price_kg, 'unit', unit)), '[]'::json)::text "
        "FROM (SELECT * FROM work_norms_materials LIMIT 8) s",
        "materials_sample"
    )
    try:
        sample = json.loads(probe or "[]")
    except Exception:
        sample = []
    print("\nпример материалов из норм-каталога:", len(sample))
    for m in sample:
        print(f"  {str(m.get('name'))[:48]:<48} {m.get('price')} ₽/{m.get('unit') or '—'}")

    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
