import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=" * 100)
print("НАЙДЕННЫЕ НОРМЫ — изучаю детально")
print("=" * 100)

def dump(bt, code, label):
    r = c.execute("""SELECT code,name,unit,price_cost,price_salary,price_salary_mach,
                     price_machines,price_materials,nr_ref,sp_ref
                     FROM rates WHERE code=? AND base_type=?""", (code, bt)).fetchone()
    if not r:
        print(f"\n{label}: {code} — НЕТ в {bt}"); return
    print(f"\n### {label}")
    print(f"  {bt} {r['code']} | {r['unit']}")
    print(f"  {r['name']}")
    print(f"  ПЗ={r['price_cost']} ОЗП={r['price_salary']} ЭМ={r['price_machines']} "
          f"ЗПМ={r['price_salary_mach']} М={r['price_materials']}")
    print(f"  НР/СП: {r['nr_ref']}/{r['sp_ref']}")
    for x in c.execute("""SELECT resource_type,resource_code,resource_name,unit,qty_per_unit
                          FROM resources WHERE work_code=? AND work_base_type=?
                          AND resource_type IN ('labor','labor_machinists')""", (code, bt)):
        print(f"    {x['resource_type']:<18} {x['qty_per_unit']:>8} {x['unit']:<8} {x['resource_name'][:56]}")

print("\n\n========== ПНР: ИЗМЕРЕНИЯ ВОЛС ==========")
for code in ("10-06-013-02", "10-06-013-03", "10-06-013-29"):
    dump("ФЕРм-2020", code, f"измерения {code}")

print("\n\n========== ПНР: МОНТАЖ КРОССА С ИЗМЕРЕНИЯМИ ==========")
for code in ("10-06-060-01", "10-06-060-02"):
    dump("ФЕРм-2020", code, f"кросс {code}")

print("\n\n========== ВЗиС: УСТАНОВКА БЛОКОВ (ВАГОН-ДОМИКОВ) ==========")
for code in ("10-02-050-01", "10-02-050-02"):
    dump("ФЕР-2020", code, f"блоки {code}")

print("\n\n========== ВЗиС: СБОРКА ВРЕМЕННЫХ ЗДАНИЙ ==========")
for code in ("21-01-001-01", "21-01-001-02"):
    dump("ФЕР-2020", code, f"врем.здания {code}")

print("\n\n" + "=" * 100)
print("ПЕРЕБАЗИРОВКА — другие формулировки")
print("=" * 100)
for pat in ("%доставк%машин%", "%транспортиров%техник%", "%перевозк%техник%",
            "%погрузк%техник%", "%перевозк%машин%", "%монтаж%оборудован%"):
    rows = c.execute("""SELECT code,base_type,name,unit FROM rates
                        WHERE name LIKE ? AND base_type IN ('ФЕР-2020','ФЕРм-2020') LIMIT 3""", (pat,)).fetchall()
    if rows:
        print(f"\n-- {pat}")
        for r in rows:
            print(f"   {r['base_type']:<10} {r['code']:<14} {r['unit']:<10} {r['name'][:64]}")

print("\n\n" + "=" * 100)
print("ЧТО В ПРИКАЗЕ 421/пр ПРО ПЕРЕБАЗИРОВКУ (гл. 9 ССР)")
print("=" * 100)
print("Перебазировка строительных организаций — это ГЛАВА 9 сводного сметного расчёта,")
print("то есть ПРОЧИЕ ЗАТРАТЫ, а не СМР. Норм ФЕР на неё и не должно быть:")
print("она считается по расчёту (521/пр, приказ 421/пр п. 179-183).")
print("Значит, калькуляция — правильный способ. Но её надо оформить как главу 9.")
