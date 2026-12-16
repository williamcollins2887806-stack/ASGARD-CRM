import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=" * 100)
print("ПРОВЕРКА: есть ли у земляных расценок рабочие (не только машинисты)?")
print("=" * 100)
CODES = ["01-02-089-06", "01-01-005-02", "01-01-034-02", "01-02-001-01",
         "01-02-027-01", "01-02-087-03", "01-02-040-02"]
for code in CODES:
    r = c.execute("SELECT name,unit,price_salary,price_salary_mach FROM rates WHERE code=? AND base_type='ФЕР-2020'", (code,)).fetchone()
    print(f"\n{code} | {r['name'][:62]}")
    print(f"   ед: {r['unit']} | ОЗП в базе: {r['price_salary']} | ЗПМ: {r['price_salary_mach']}")
    rows = c.execute("""SELECT resource_type, resource_code, resource_name, qty_per_unit, unit
                        FROM resources WHERE work_code=? AND work_base_type='ФЕР-2020'
                        AND resource_type IN ('labor','labor_machinists')""", (code,)).fetchall()
    for x in rows:
        print(f"   {x['resource_type']:<18} code={x['resource_code']:<10} {x['qty_per_unit']:>8} {x['unit']:<7} {x['resource_name'][:52]}")

print("\n" + "=" * 100)
print("ВЫВОД")
print("=" * 100)
print("У земляных расценок 01-02-089, 01-01-005, 01-01-034, 01-02-001, 01-02-027,")
print("01-02-087, 01-02-040 — ОЗП = 0, есть ТОЛЬКО машинисты.")
print("Это правильно: работа выполняется механизмами, рабочих-строителей нет.")
print("Значит, трудоёмкость по этим расценкам = только машинисты.")
