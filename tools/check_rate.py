# -*- coding: utf-8 -*-
import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
cur = c.cursor()
cur.execute("PRAGMA table_info(resources)")
print("resources cols:", [r[1] for r in cur.fetchall()])

for code in ("23-01-001-01", "01-02-089-06", "01-01-005-02"):
    print("\n" + "=" * 104)
    cur.execute("""SELECT code, base_type, name, unit, price_cost, price_salary,
                          price_machines, price_salary_mach, price_materials
                   FROM rates WHERE code = ?""", (code,))
    for r in cur.fetchall():
        print("CODE %s | %s | %s" % (r[0], r[1], r[2]))
        print("  ед: %s | всего %.2f | ОЗП %.2f | ЭМ %.2f | ЗПМ %.2f | МАТ %.2f"
              % (r[3], r[4] or 0, r[5] or 0, r[6] or 0, r[7] or 0, r[8] or 0))
    cur.execute("""SELECT r.code, res.* FROM resources res
                   JOIN rates r ON r.code = res.rate_code
                   WHERE r.code = ?""", (code,))
    cols = [d[0] for d in cur.description]
    rows = cur.fetchall()
    if rows:
        print("  ресурсы (%d):" % len(rows))
        for row in rows:
            d = dict(zip(cols, row))
            print("   ", {k: v for k, v in d.items() if k != "code" and v not in (None, "", 0)})
    else:
        print("  (нет состава)")
