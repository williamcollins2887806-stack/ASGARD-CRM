# -*- coding: utf-8 -*-
import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row
c2 = sqlite3.connect(r"D:\tools\smeta-mcp\data\indices.sqlite")
c2.row_factory = sqlite3.Row

print("=== 1. ПЭ футляр Ду110 внутри ГНБ 25-10-001-01? ===")
for m in c.execute("""SELECT resource_code,resource_name,unit,qty_per_unit FROM resources
                      WHERE work_code='25-10-001-01' AND work_base_type='ФЕР-2020'
                      AND (resource_name LIKE '%полиэтилен%' OR resource_name LIKE '%труб%')"""):
    print(f"   {m['resource_code']:<20} {m['qty_per_unit']:>8} {m['unit']:<6} {m['resource_name'][:62]}")

print("\n=== 2. Лучшие расценки на песчаную подсыпку (сборник 1) ===")
for pat in ("%подсыпк%пес%", "%присыпк%", "%основани%песчан%", "%песок%транше%"):
    rows = c.execute("""SELECT code,base_type,name,unit,price_cost,price_materials,nr_ref
                        FROM rates WHERE name LIKE ? AND base_type='ФЕР-2020' LIMIT 6""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for x in rows:
        print(f"   {x['code']:<14} {x['unit']:<10} ПЗ={x['price_cost']:>9} М={x['price_materials']:>8} {x['nr_ref']:<14} {x['name'][:60]}")

print("\n=== 3. Муфта оптическая: цена по ФССЦ ===")
for code in ("22.2.02.08-1012", "22.2.02.08-1009"):
    for z in (157, 191, 254):
        r = c2.execute("""SELECT price_zone_id,period_name,base_price,index_value,resource_name,unit
                          FROM indices WHERE resource_code=? AND price_zone_id=? AND period_id=427""",
                       (code, z)).fetchone()
        if r:
            print(f"   {code} z={z} {r['period_name']}: base={r['base_price']} idx={r['index_value']} {r['unit']} {r['resource_name'][:50]}")
            break
    else:
        print(f"   {code} — индекса нет")

print("\n=== 4. Заземлитель: цена стержня ===")
for pat in ("%заземлител%стерж%", "%заземлитель%уголок%", "%электрод%заземл%"):
    rows = c.execute("""SELECT DISTINCT code,base_type,name,unit FROM resources_catalog
                        WHERE name LIKE ? LIMIT 5""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for x in rows:
        print(f"   {x['base_type']:<8} {x['code']:<22} {x['unit']:<8} {x['name'][:66]}")

print("\n=== 5. Муфта: есть ли в каталоге именно ОПТИЧЕСКАЯ муфта как изделие ===")
for pat in ("%муфта%оптическ%", "%муфта%тупиков%", "%муфта%проходн%"):
    rows = c.execute("""SELECT DISTINCT code,base_type,name,unit FROM resources_catalog
                        WHERE name LIKE ? LIMIT 6""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for x in rows:
        print(f"   {x['base_type']:<8} {x['code']:<22} {x['unit']:<8} {x['name'][:66]}")

print("\n=== 6. ПНР расценки для ВОЛС ===")
for pat in ("%измерен%волс%", "%волоконно%оптическ%измерен%", "%рефлектометр%", "%приемо%сдаточ%кабел%"):
    rows = c.execute("""SELECT code,base_type,name,unit,price_cost FROM rates
                        WHERE name LIKE ? AND base_type='ФЕРп-2020' LIMIT 5""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for x in rows:
        print(f"   {x['code']:<16} {x['unit']:<12} ПЗ={x['price_cost']:>8} {x['name'][:62]}")
