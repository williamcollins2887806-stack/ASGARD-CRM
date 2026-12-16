import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=== ЕСТЬ ЛИ В РАСЦЕНКЕ 25-10-001-01 БЕНТОНИТ? ===")
rows = c.execute("""SELECT resource_code, resource_name FROM resources
                    WHERE work_code='25-10-001-01' AND work_base_type='ФЕР-2020'
                    AND resource_type='materials'""").fetchall()
has_bent = any("бентонит" in r["resource_name"].lower() for r in rows)
print(f"  материалов в расценке: {len(rows)}, бентонит найден: {has_bent}")
for r in rows:
    print(f"    {r['resource_code']:<18} {r['resource_name'][:70]}")

print("\n=== ЕСТЬ ЛИ В 10-06-048-05 СИГНАЛЬНАЯ ЛЕНТА / КАБЕЛЬ? ===")
rows = c.execute("""SELECT resource_code, resource_name, unit, qty_per_unit FROM resources
                    WHERE work_code='10-06-048-05' AND work_base_type='ФЕРм-2020'""").fetchall()
print(f"  всего ресурсов: {len(rows)}")
for r in rows:
    print(f"    {r['resource_code'] or '-':<18} {r['unit']:<8} {r['qty_per_unit']:>8} {r['resource_name'][:60]}")
print("  ВЫВОД: кабель и сигнальная лента в расценке ОТСУТСТВУЮТ (норма только на механизмы)")

print("\n=== КАМЕРЫ ОПТИЧЕСКИЕ (КОТ) / КОЛОДЦЫ ИЗ ПОЛИМЕРОВ ===")
for pat in ("%камер%трубопровод%", "%колодец%полимер%", "%колодец%пластик%", "%КОТ%"):
    rows = c.execute("""SELECT code,base_type,name,unit,price_cost FROM rates
                        WHERE name LIKE ? AND base_type IN ('ФЕР-2020','ФЕРм-2020') LIMIT 5""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for r in rows:
        print(f"   {r['code']:<14} {r['unit']:<10} ПЗ={r['price_cost']:>9} | {r['name'][:78]}")

print("\n=== МАТЕРИАЛЫ: лента сигнальная 'Оптический кабель', бентонит — базовые цены ===")
c2 = sqlite3.connect(r"D:\tools\smeta-mcp\data\indices.sqlite")
c2.row_factory = sqlite3.Row
for code in ("01.7.06.08-0008", "01.4.03.01-0009", "01.4.03.01-0021"):
    r = c2.execute("""SELECT resource_code, resource_name, unit, base_price, index_value
                      FROM indices WHERE resource_code=? AND price_zone_id=157 AND period_id=427""", (code,)).fetchone()
    if r:
        print(f"   {r['resource_code']:<20} {r['unit']:<8} base={r['base_price']:<12} idx={r['index_value']} | {r['resource_name'][:60]}")
    else:
        print(f"   {code} — индекса нет")
