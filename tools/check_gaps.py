import sqlite3, sys, json
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=== ЧТО ВХОДИТ В РАСЦЕНКУ 25-10-001-01 (ГНБ) ===")
for bt in ("ФЕР-2020",):
    for r in c.execute("""SELECT resource_type, resource_code, resource_name, unit, qty_per_unit
                          FROM resources WHERE work_code='25-10-001-01' AND work_base_type=?""", (bt,)):
        print(f"  {r['resource_type']:<18} {r['resource_code']:<16} {r['unit']:<8} {r['qty_per_unit']:>10} | {r['resource_name'][:70]}")

print("\n=== ЧТО ВХОДИТ В 10-06-048-05 (прокладка ВОК) ===")
for r in c.execute("""SELECT resource_type, resource_code, resource_name, unit, qty_per_unit
                      FROM resources WHERE work_code='10-06-048-05' AND work_base_type='ФЕРм-2020'"""):
    print(f"  {r['resource_type']:<18} {r['resource_code']:<16} {r['unit']:<8} {r['qty_per_unit']:>10} | {r['resource_name'][:70]}")

print("\n=== есть ли сигнальная лента в каталоге ФССЦ ===")
for pat in ("%сигнальн%", "%лента%"):
    rows = c.execute("""SELECT DISTINCT code,base_type,name,unit FROM resources_catalog
                        WHERE name LIKE ? LIMIT 12""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for r in rows:
        print(f"   {r['base_type']:<8} {r['code']:<22} {r['unit']:<8} {r['name'][:78]}")

print("\n=== шлам бурения / вывоз грунта: есть ли расценки ===")
for pat in ("%шлам%", "%вывоз%грунт%", "%утилизац%грунт%"):
    rows = c.execute("""SELECT code,base_type,name,unit,price_cost FROM rates
                        WHERE name LIKE ? AND base_type='ФЕР-2020' LIMIT 5""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for r in rows:
        print(f"   {r['code']:<14} {r['unit']:<10} {r['price_cost']:>10} | {r['name'][:80]}")

print("\n=== перевозка грузов автосамосвалом ФССЦпг (для шлама/грунта) ===")
rows = c.execute("""SELECT code,name,unit,price_cost FROM rates
                    WHERE base_type='ФССЦпг-2020' AND name LIKE '%самосвал%'
                    ORDER BY code LIMIT 8""").fetchall()
print(f"  найдено {len(rows)}")
for r in rows:
    print(f"   {r['code']:<26} {r['unit']:<10} {r['price_cost']:>10} | {r['name'][:70]}")
