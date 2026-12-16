#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Факт работы №11: ФОТ по людям, смены, объём трубок из ТЗ.

Сверяем слова РП: «4 ТО по 1722 трубки по 6 м, ~40 км, себестоимость 18 млн».
В базе: cost_fact 15 243 431,96 (по work_expenses — 16 114 451,96).
Смотрим ФОТ: сколько человеко-смен и какая ставка вышла по факту.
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

    print("=== ФОТ по людям (работа 11) ===")
    print(q("SELECT coalesce(fot_employee_name,'—') || ' | строк ' || count(*) "
            "|| ' | сумма ' || round(sum(amount),2) "
            "|| ' | дней ' || count(DISTINCT date) "
            "FROM work_expenses WHERE work_id=11 AND category='fot' "
            "GROUP BY fot_employee_name ORDER BY sum(amount) DESC;", "f1"))

    print("\n=== ФОТ: разбивка по месяцам ===")
    print(q("SELECT to_char(date,'YYYY-MM') || ' | ' || count(*) || ' | ' || round(sum(amount),2) "
            "|| ' | людей ' || count(DISTINCT fot_employee_name) "
            "FROM work_expenses WHERE work_id=11 AND category='fot' "
            "GROUP BY 1 ORDER BY 1;", "f2"))

    print("\n=== состав ФОТ-строк (база/суточные/премия) ===")
    print(q("SELECT 'base=' || round(coalesce(sum(fot_base_pay),0),2) "
            "|| ' | per_diem=' || round(coalesce(sum(fot_per_diem),0),2) "
            "|| ' | bonus=' || round(coalesce(sum(fot_bonus),0),2) "
            "|| ' | итого=' || round(coalesce(sum(amount),0),2) "
            "FROM work_expenses WHERE work_id=11 AND category='fot';", "f3"))

    print("\n=== пайковые / проживание / билеты ===")
    print(q("SELECT category || ' | строк ' || count(*) || ' | сумма ' || round(sum(amount),2) "
            "|| ' | людей ' || count(DISTINCT coalesce(fot_employee_name, employee_id::text, paid_by)) "
            "FROM work_expenses WHERE work_id=11 AND category IN ('per_diem','accommodation','tickets') "
            "GROUP BY category;", "f4"))

    print("\n=== материалы: топ-15 ===")
    print(q("SELECT coalesce(description,'—') || ' | ' || round(amount,2) "
            "FROM work_expenses WHERE work_id=11 AND category='materials' "
            "ORDER BY amount DESC LIMIT 15;", "f5"))

    print("\n=== other: что туда попало ===")
    print(q("SELECT coalesce(description,'—') || ' | ' || round(amount,2) "
            "FROM work_expenses WHERE work_id=11 AND category='other' "
            "ORDER BY amount DESC LIMIT 12;", "f6"))

    print("\n=== ТЗ/документы с объёмом трубок (ищем 1722 / 901) ===")
    print(q("SELECT coalesce(string_agg(x, E'\\n'), '—') FROM ("
            "SELECT id || ': ' || coalesce(original_name,'') AS x FROM documents "
            "WHERE work_id=11 AND (original_name ILIKE '%901%' OR original_name ILIKE '%ТЗ%' "
            "OR original_name ILIKE '%ведомост%' OR original_name ILIKE '%дефект%') LIMIT 15) t;", "d"))
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
