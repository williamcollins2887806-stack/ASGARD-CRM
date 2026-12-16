# -*- coding: utf-8 -*-
import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=== 1. ЗИМНИК: что в ПОС п.8.6 (только снег?) ===")
print("   ПОС: 'Устройство насыпи из снега; Уплотнение снежного покрова; Планировка верха и откосов'")
print("   → ПЕСКА В ЗИМНИКЕ НЕТ. Только снег. Проверяю, нет ли песка в моих расценках зимника.")
for code in ("01-02-087-03", "01-02-001-01", "01-02-027-01"):
    r = c.execute("SELECT name,price_materials,unit FROM rates WHERE code=? AND base_type='ФЕР-2020'", (code,)).fetchone()
    mats = c.execute("""SELECT count(*) FROM resources WHERE work_code=? AND work_base_type='ФЕР-2020'
                        AND resource_type='materials'""", (code,)).fetchone()[0]
    print(f"   {code}: М={r['price_materials']} руб., материалов={mats} → {r['name'][:60]}")

print("\n=== 2. ПРАВИЛЬНАЯ расценка для песчаной постели под трубопровод/кабель ===")
Q = ["%основани%под%трубопровод%", "%постел%песчан%", "%присыпк%трубопровод%",
     "%обсыпк%трубопровод%", "%подсыпк%под%трубопровод%", "%основание%транше%"]
for pat in Q:
    rows = c.execute("""SELECT code,base_type,name,unit,price_cost,price_materials,nr_ref
                        FROM rates WHERE name LIKE ? AND base_type='ФЕР-2020' LIMIT 6""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for x in rows:
        print(f"   {x['code']:<14} {x['unit']:<10} ПЗ={x['price_cost']:>9} М={x['price_materials']:>7} | {x['name'][:62]}")

print("\n=== 3. 01-01-034 / 01-01-033: есть ли песок внутри ===")
for code in ("01-01-034-02", "01-01-033-01"):
    mats = c.execute("""SELECT resource_name,unit,qty_per_unit FROM resources
                        WHERE work_code=? AND work_base_type='ФЕР-2020' AND resource_type='materials'""", (code,)).fetchall()
    print(f"   {code}: материалов {len(mats)}")
    for m in mats:
        print(f"      {m['qty_per_unit']} {m['unit']} {m['resource_name'][:55]}")

print("\n=== 4. МУФТА ОПТИЧЕСКАЯ: какой шифр ФССЦ и цена ===")
c2 = sqlite3.connect(r"D:\tools\smeta-mcp\data\indices.sqlite")
c2.row_factory = sqlite3.Row
for code in ("22.2.02.08-1012", "22.2.02.20-1020"):
    r = c2.execute("""SELECT period_name,base_price,index_value,resource_name,unit
                      FROM indices WHERE resource_code=? AND price_zone_id=157 AND period_id=427""", (code,)).fetchone()
    print(f"   {code}: {r['base_price'] if r else 'НЕТ'} × {r['index_value'] if r else '-'} {r['unit'] if r else ''} | {r['resource_name'][:55] if r else ''}")

print("\n=== 5. ПНР: расценки ФЕРп для ВОЛС ===")
for pat in ("%волоконно%", "%кабельн%лини%", "%измерен%затухан%"):
    rows = c.execute("""SELECT code,base_type,name,unit,price_cost FROM rates
                        WHERE name LIKE ? AND base_type='ФЕРп-2020' LIMIT 6""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for x in rows:
        print(f"   {x['code']:<16} {x['unit']:<12} ПЗ={x['price_cost']:>9} | {x['name'][:62]}")
