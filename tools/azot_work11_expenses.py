#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Факт по работе №11 (Азот 901Г): расходы по статьям, состав, часы.

Это эталон для сверки: РП говорит «4 ТО по 1722 трубки по 6 м, ~40 км,
себестоимость 18 млн». Смотрим, что в базе.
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

    print("=== work_expenses: суммы по категориям ===")
    print(q("SELECT string_agg(column_name, ',' ORDER BY ordinal_position) "
            "FROM information_schema.columns WHERE table_name='work_expenses';", "c1"))
    print(q("SELECT 'ВСЕГО: ' || count(*) || ' строк, сумма ' || round(coalesce(sum(amount),0),2) "
            "FROM work_expenses WHERE work_id = 11;", "s1"))
    print(q("SELECT coalesce(category,'—') || ' | ' || count(*) || ' | ' || round(coalesce(sum(amount),0),2) "
            "FROM work_expenses WHERE work_id = 11 GROUP BY category ORDER BY sum(amount) DESC;", "s2"))

    print("\n=== work_expense_items (детально) ===")
    print(q("SELECT string_agg(column_name, ',' ORDER BY ordinal_position) "
            "FROM information_schema.columns WHERE table_name='work_expense_items';", "c2"))
    print(q("SELECT 'ВСЕГО: ' || count(*) || ' строк, ' || round(coalesce(sum(total_amount),0),2) "
            "FROM work_expense_items WHERE work_id = 11;", "s3"))
    print(q("SELECT coalesce(kind,'—') || ' | ' || coalesce(name,'') || ' | ' || coalesce(qty::text,'') "
            "|| ' | ' || coalesce(unit,'') || ' | ' || coalesce(total_amount::text,'') "
            "FROM work_expense_items WHERE work_id = 11 ORDER BY total_amount DESC NULLS LAST LIMIT 25;", "s4"))

    print("\n=== travel_expenses ===")
    print(q("SELECT 'ВСЕГО: ' || count(*) || ' | ' || round(coalesce(sum(amount),0),2) "
            "FROM travel_expenses WHERE work_id = 11;", "s5"))

    print("\n=== состав (staff) работы 11 ===")
    print(q("SELECT coalesce(staff_ids_json::text,'[]') FROM works WHERE id = 11;", "st"))

    print("\n=== документы работы 11 ===")
    print(q("SELECT coalesce(string_agg(x, E'\\n'), '—') FROM ("
            "SELECT id || ': ' || coalesce(original_name,'') || ' (ocr=' || length(coalesce(ocr_text,'')) || ')' AS x "
            "FROM documents WHERE work_id = 11 ORDER BY id) t;", "docs"))
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
