# -*- coding: utf-8 -*-
import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=" * 100)
print("1. ПЕСОК: сколько его ВНУТРИ расценки 31-01-039-02")
print("=" * 100)
r = c.execute("SELECT qty_per_unit FROM resources WHERE work_code='31-01-039-02' AND work_base_type='ФЕР-2020' AND resource_code='02.3.01.02'").fetchone()
print(f"   На 100 м3 основания: {r['qty_per_unit']} м3 песка")
V_SAND = D("38443.68")
units = V_SAND / D("100")
print(f"   Объём основания: {V_SAND} м3 → {units:.2f} единиц")
print(f"   Песок внутри расценки: {units * D(str(r['qty_per_unit'])):.0f} м3")
print(f"   Я вынес отдельно:     {V_SAND:.0f} м3")
print("   → ДВОЙНОЙ СЧЁТ. Надо исключить материал из расценки.")

print()
print("=" * 100)
print("2. МУФТА ОПТИЧЕСКАЯ: есть ли она в расценке 10-06-061-05")
print("=" * 100)
for m in c.execute("""SELECT resource_code, resource_name, qty_per_unit FROM resources
                      WHERE work_code='10-06-061-05' AND work_base_type='ФЕРм-2020'
                      AND resource_type='materials'"""):
    print(f"   · {m['resource_code']:<20} {m['qty_per_unit']:>8} {m['resource_name'][:66]}")
print("   → Муфты как изделия НЕТ. Только кронштейн, спирт, электроэнергия.")
print("   → ПРОПУСК: муфту надо ставить отдельной строкой!")

print()
print("=" * 100)
print("3. СТОЛБИК КИП: есть ли в 10-06-015-08")
print("=" * 100)
for m in c.execute("""SELECT resource_code, resource_name, qty_per_unit FROM resources
                      WHERE work_code='10-06-015-08' AND work_base_type='ФЕРм-2020'
                      AND resource_type='materials'"""):
    print(f"   · {m['resource_code']:<20} {m['qty_per_unit']:>8} {m['resource_name'][:66]}")
print("   → Столбик СЗК ЕСТЬ. Отдельно не нужен. Верно.")

print()
print("=" * 100)
print("4. ЗАЗЕМЛИТЕЛЬ: есть ли стержень в 33-03-004-01")
print("=" * 100)
for m in c.execute("""SELECT resource_code, resource_name, qty_per_unit FROM resources
                      WHERE work_code='33-03-004-01' AND work_base_type='ФЕР-2020'
                      AND resource_type='materials'"""):
    print(f"   · {m['resource_code']:<20} {m['qty_per_unit']:>8} {m['resource_name'][:66]}")
print("   → Стержня заземлителя НЕТ. ПРОПУСК.")

print()
print("=" * 100)
print("5. ГНБ: что за трубы внутри 25-10-001-01 (кожух Ду400?)")
print("=" * 100)
for m in c.execute("""SELECT resource_code, resource_name, unit, qty_per_unit FROM resources
                      WHERE work_code='25-10-001-01' AND work_base_type='ФЕР-2020'
                      AND resource_code LIKE '23.5%'"""):
    print(f"   · {m['resource_code']:<20} {m['qty_per_unit']:>8} {m['unit']:<6} {m['resource_name'][:60]}")
print("   → Труба стальная 30.3 м = кожух Ду400 на 30 м перехода. ЕСТЬ в расценке.")
print("   → ПЭ футляр Ду110 — надо проверить, есть ли.")

print()
print("=" * 100)
print("6. ЦЕНЫ на пропущенное в каталоге ФССЦ/ФСБЦ")
print("=" * 100)
for pat, label in (("%муфт%оптическ%", "муфта оптическая"), ("%муфт%", "муфта"),
                   ("%заземлител%", "заземлитель"), ("%стержень%заземл%", "стержень")):
    rows = c.execute("""SELECT DISTINCT code,base_type,name,unit FROM resources_catalog
                        WHERE name LIKE ? LIMIT 8""", (pat,)).fetchall()
    print(f"\n-- {label}: {len(rows)}")
    for x in rows:
        print(f"   {x['base_type']:<8} {x['code']:<22} {x['unit']:<10} {x['name'][:70]}")
