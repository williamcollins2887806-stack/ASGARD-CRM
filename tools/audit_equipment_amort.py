#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Есть ли наше оборудование в CRM с ценой — для амортизации B4.

Проверяем: equipment (purchase_price, useful_life_months, book_value) и
work_norm_equipment. Если данных нет — B4 законно 0, и это надо сказать
прямо, а не оставлять пустую строку без объяснения.
"""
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

    def q(sql, tag):
        remote = f"/tmp/{tag}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -F '|' -f {remote}; rm -f {remote}", timeout=120)
        d = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{tag}] ERR:", e[:300])
        return d

    print("== оборудование с ценой и сроком ==")
    print(q("SELECT count(*) || ' всего, из них с ценой: ' || count(*) FILTER (WHERE purchase_price > 0) "
            "|| ', с book_value: ' || count(*) FILTER (WHERE book_value > 0) "
            "|| ', с useful_life: ' || count(*) FILTER (WHERE useful_life_months > 0) "
            "FROM equipment WHERE is_active IS NOT FALSE;", "e1"))

    print("\n== примеры (насосы/установки/компрессоры) ==")
    print(q("SELECT name || ' | ' || coalesce(purchase_price::text,'—') || ' ₽ | ' "
            "|| coalesce(useful_life_months::text,'—') || ' мес | book=' "
            "|| coalesce(book_value::text,'—') "
            "FROM equipment WHERE is_active IS NOT FALSE AND purchase_price > 0 "
            "AND (name ILIKE '%насос%' OR name ILIKE '%установк%' OR name ILIKE '%компрессор%' "
            "OR name ILIKE '%АВД%' OR name ILIKE '%эндоскоп%' OR name ILIKE '%камат%') LIMIT 12;", "e2"))

    print("\n== work_norm_equipment (нормативная привязка) ==")
    print(q("SELECT count(*) || ' строк' FROM work_norm_equipment;", "e3"))
    print(q("SELECT string_agg(column_name, ',' ORDER BY ordinal_position) "
            "FROM information_schema.columns WHERE table_name='work_norm_equipment';", "e4"))
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
