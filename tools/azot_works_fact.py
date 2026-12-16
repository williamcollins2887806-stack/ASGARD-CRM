#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Работы КАО Азот: факт себестоимости, объёмы, трубки, км.

Тендеры 19 (901Г-1,901Г-2, 18 891 000) и 1602 (Аммиак-2, выиграли) —
прошлогодние объекты. Нужны факты: cost_fact, объём трубок, длина, км.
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

    print("=== работы КАО Азот (факт) ===")
    print("id | №работы | название | объект | статус | cost_plan | cost_fact | contract")
    print(q("SELECT id || ' | ' || coalesce(work_number,'') || ' | ' "
            "|| left(coalesce(work_title,''), 70) || ' | ' || left(coalesce(object_name,''), 34) "
            "|| ' | ' || coalesce(work_status,'') || ' | ' || coalesce(cost_plan::text,'—') "
            "|| ' | ' || coalesce(cost_fact::text,'—') || ' | ' || coalesce(contract_value::text,'—') "
            "FROM works WHERE customer_name ILIKE '%азот%' OR object_name ILIKE '%901%' "
            "ORDER BY coalesce(closed_at, completed_at, created_at) DESC NULLS LAST LIMIT 25;", "wr"))

    print("\n=== по тендеру 19 (901Г) ===")
    print(q("SELECT coalesce(work_title,'—') || ' | cost_plan=' || coalesce(cost_plan::text,'—') "
            "|| ' | cost_fact=' || coalesce(cost_fact::text,'—') "
            "|| ' | contract=' || coalesce(contract_value::text,'—') "
            "|| ' | crew=' || coalesce(crew_size::text,'—') "
            "|| ' | start=' || coalesce(start_fact::text,'—') "
            "|| ' | end=' || coalesce(end_fact::text,'—') "
            "|| ' | closed=' || coalesce(closed_at::date::text,'—') "
            "FROM works WHERE tender_id = 19;", "t19"))

    print("\n=== по тендеру 1602 (Аммиак-2) ===")
    print(q("SELECT coalesce(work_title,'—') || ' | cost_plan=' || coalesce(cost_plan::text,'—') "
            "|| ' | cost_fact=' || coalesce(cost_fact::text,'—') "
            "|| ' | contract=' || coalesce(contract_value::text,'—') "
            "|| ' | crew=' || coalesce(crew_size::text,'—') "
            "|| ' | closed=' || coalesce(closed_at::date::text,'—') "
            "FROM works WHERE tender_id = 1602;", "t1602"))

    print("\n=== report_json тендера 19 (объёмы/трубки) ===")
    print(q("SELECT coalesce(report_json::text,'') FROM tender_rp_reviews WHERE tender_id = 19;", "r19")[:1500])
    print("\n=== report_json тендера 1602 ===")
    print(q("SELECT coalesce(report_json::text,'') FROM tender_rp_reviews WHERE tender_id = 1602;", "r1602")[:1500])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
