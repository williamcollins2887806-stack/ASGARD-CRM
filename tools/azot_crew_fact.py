#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Прошлогодняя бригада: сколько людей, дней, смен вышло по факту ФОТ.

Сверяем с #2172, где расчёт даёт 8 слесарей × 2 смены = 16 чел/сут, 12 сут.
Если по факту было столько же — состав верный.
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
            print(f"[{tag}] ERR:", e[:300])
        return d

    print("=== ФОТ по месяцам (работа 11) ===")
    print(q("SELECT to_char(date,'YYYY-MM') AS m, count(*) AS rows, round(sum(amount),2) AS sum, "
            "count(DISTINCT fot_employee_name) AS people "
            "FROM work_expenses WHERE work_id=11 AND category='fot' GROUP BY 1 ORDER BY 1;", "m"))

    print("\n=== пайковые: сколько человеко-дней ===")
    print(q("SELECT 'строк ' || count(*) || ', сумма ' || round(sum(amount),2) "
            "|| ', чел-дней ' || round(sum(amount)/1000, 1) "
            "FROM work_expenses WHERE work_id=11 AND category='per_diem';", "p1"))

    print("\n=== проживание: человеко-ночей ===")
    print(q("SELECT 'строк ' || count(*) || ', сумма ' || round(sum(amount),2) "
            "|| ', чел-ночей ' || round(sum(amount)/1250, 1) "
            "FROM work_expenses WHERE work_id=11 AND category='accommodation';", "p2"))

    print("\n=== билеты: сколько перелётов ===")
    print(q("SELECT 'строк ' || count(*) || ', сумма ' || round(sum(amount),2) "
            "FROM work_expenses WHERE work_id=11 AND category='tickets';", "p3"))

    print("\n=== период работ по факту ===")
    print(q("SELECT 'start_plan=' || coalesce(start_plan::text,'—') "
            "|| ' end_plan=' || coalesce(end_plan::text,'—') "
            "|| ' end_fact=' || coalesce(end_fact::text,'—') "
            "|| ' closed=' || coalesce(closed_at::date::text,'—') FROM works WHERE id=11;", "per"))

    print("\n=== людей всего по ФОТ ===")
    print(q("SELECT 'людей ' || count(DISTINCT fot_employee_name) "
            "|| ', ФОТ ' || round(sum(amount),2) "
            "|| ', средняя на человека ' || round(sum(amount)/count(DISTINCT fot_employee_name),2) "
            "FROM work_expenses WHERE work_id=11 AND category='fot';", "ppl"))
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
