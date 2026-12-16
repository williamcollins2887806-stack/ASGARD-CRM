# -*- coding: utf-8 -*-
"""Нормативы ФЕР на рытьё траншеи — чтобы обосновать скорость бульдозера/фрезы."""
import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
cur = c.cursor()

CODES = ["01-01-005-01", "01-01-005-02", "01-01-005-03",
         "01-02-089-06", "01-01-034-02", "01-02-001-01",
         "01-01-003-01", "01-01-004-01"]

for code in CODES:
    cur.execute("""SELECT name, unit, price_salary, price_machines,
                          price_salary_mach, price_cost
                   FROM rates WHERE code=? AND base_type='ФЕР-2020'""", (code,))
    r = cur.fetchone()
    if not r:
        continue
    print("=" * 96)
    print(f"{code} | {r[0][:70]}")
    print(f"  ед.: {r[1]} | цена {r[5]:.2f} | ОЗП {r[2]:.2f} | ЭМ {r[3]:.2f}")
    cur.execute("""SELECT resource_type, resource_code, resource_name, unit, qty_per_unit
                   FROM resources WHERE work_code=? AND work_base_type='ФЕР-2020'""",
                (code,))
    for t, cd, nm, u, q in cur.fetchall():
        print(f"    {t:<16}{str(cd or '')[:12]:<14}{str(nm)[:52]:<54}{u:<8}{q}")
