#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Прошлогодний объект КАО Азот: 4 ТО по 1722 трубки, ~40 км, себестоимость 18 млн.

Ищем в работах (`works`) — по заказчику, названию, объёму. Нужны факты:
  • сколько трубок и какая длина;
  • какая вышла себестоимость;
  • сколько человеко-часов и дней;
  • кто была бригада.
Это эталон для сверки: на #2172 тот же заказчик, тот же аппарат 901.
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
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -F '|' -f {remote}; rm -f {remote}", timeout=180)
        d = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{tag}] ERR:", e[:400])
        return d

    print("=== работы по Азоту (все годы) ===")
    print(q("SELECT w.id || ' | ' || coalesce(w.name,'') || ' | ' || coalesce(w.customer,'') "
            "|| ' | ' || coalesce(w.status,'') || ' | ' || coalesce(w.created_at::date::text,'') "
            "FROM works w WHERE w.name ILIKE '%азот%' OR w.customer ILIKE '%азот%' "
            "ORDER BY w.created_at DESC LIMIT 30;", "w1"))

    print("\n=== колонки works ===")
    print(q("SELECT string_agg(column_name, ',' ORDER BY ordinal_position) "
            "FROM information_schema.columns WHERE table_name='works';", "wc"))

    print("\n=== тендеры КАО Азот (все) ===")
    print(q("SELECT id || ' | ' || coalesce(tender_title,'') || ' | ' || coalesce(customer_name,'') "
            "|| ' | ' || coalesce(tender_status,'') || ' | ' || coalesce(year::text,'') "
            "|| ' | ' || coalesce(period,'') || ' | ' || coalesce(estimated_sum::text,'') "
            "|| ' | ' || coalesce(created_at::date::text,'') "
            "FROM tenders WHERE customer_name ILIKE '%азот%' ORDER BY id;", "t1"))
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
