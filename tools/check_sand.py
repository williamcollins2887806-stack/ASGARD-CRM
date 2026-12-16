# -*- coding: utf-8 -*-
import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
cur = c.cursor()

def comp(code, bt):
    print("\n" + "=" * 100)
    cur.execute("""SELECT name, unit, price_cost, price_salary, price_machines,
                          price_salary_mach, price_materials, nr_ref, sp_ref
                   FROM rates WHERE code=? AND base_type=?""", (code, bt))
    r = cur.fetchone()
    if not r:
        print("нет"); return
    print("%s | %s" % (code, r[0]))
    print("  ед: %s | всего %.2f | ОЗП %.2f | ЭМ %.2f | ЗПМ %.2f | МАТ %.2f | НР %s | СП %s"
          % (r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]))
    cur.execute("""SELECT resource_type, resource_code, resource_name, unit, qty_per_unit
                   FROM resources WHERE work_code=? AND work_base_type=?""", (code, bt))
    rows = cur.fetchall()
    print("  СОСТАВ (%d):" % len(rows))
    for t, cd, nm, u, q in rows:
        print("    %-10s %-16s %-58s %-9s %s" % (t, cd or "", (nm or "")[:58], u, q))

comp("23-01-001-01", "ФЕР-2020")

print("\n" + "=" * 100)
print("ПОИСК альтернатив для песчаного основания в траншее (ФЕР-2020):")
print("=" * 100)
for kw in ("основани", "подстилающ", "песчан"):
    cur.execute("""SELECT code, name, unit, price_cost FROM rates
                   WHERE base_type='ФЕР-2020' AND name LIKE ?
                     AND (code LIKE '01-%' OR code LIKE '23-%' OR code LIKE '25-%')
                   LIMIT 14""", ("%" + kw + "%",))
    rows = cur.fetchall()
    if rows:
        print("\n--- по слову «%s» (%d):" % (kw, len(rows)))
        for cd, nm, u, p in rows:
            print("   %-14s %-70s %-10s %10.2f" % (cd, nm[:70], u, p))
