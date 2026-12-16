import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=" * 104)
print("ГНБ: ЧТО ВХОДИТ В РАСЦЕНКУ 25-10-001-01 (может, я что-то не учёл)")
print("=" * 104)
r = c.execute("""SELECT name,unit,price_cost,price_salary,price_machines,price_materials
                 FROM rates WHERE code='25-10-001-01' AND base_type='ФЕР-2020'""").fetchone()
print(f"  {r['name']}")
print(f"  ед: {r['unit']} | ПЗ={r['price_cost']} ОЗП={r['price_salary']} "
      f"ЭМ={r['price_machines']} М={r['price_materials']}")
print("\n  Состав ресурсов:")
for x in c.execute("""SELECT resource_type,resource_code,resource_name,unit,qty_per_unit
                      FROM resources WHERE work_code='25-10-001-01' AND work_base_type='ФЕР-2020'
                      ORDER BY resource_type"""):
    print(f"    {x['resource_type']:<18} {x['qty_per_unit']:>9} {x['unit']:<8} {x['resource_name'][:62]}")

print("\n" + "=" * 104)
print("ПРОВЕРКА: что ПОС п. 8.5.5 требует, а в расценке есть/нет")
print("=" * 104)
CHECKS = [
    ("устройство временных площадок", "есть ли в расценке?", "Скорее НЕТ — это ВЗиС"),
    ("разработка рабочего и приемного котлованов", "входит", "земляные работы в расценке"),
    ("сборка ПЭ трубопровода Ду125 для раствора", "входит частично", "труба для раствора — 10-кратная оборачиваемость"),
    ("монтаж оборудования, установка бурового агрегата", "входит", "монтаж установки — расценка 04-01-079"),
    ("разработка скважины Ду400", "входит", "основная работа"),
    ("протаскивание футляра 110 мм (основной + резерв)", "НЕТ в расценке", "моя отдельная строка — труба ПЭ"),
    ("затягивание кабеля в трубу", "НЕТ", "это прокладка ВОК 10-06-048"),
    ("герметизация концов трубы", "НЕТ", "надо добавить"),
    ("демонтаж буровой установки", "НЕТ", "расценка 04-01-080"),
    ("обратная засыпка котлованов", "входит", ""),
    ("демонтаж временных площадок", "НЕТ", ""),
    ("транспортировка грунта и раствора в пункт приема", "НЕТ", "это перевозка/вывоз шлама"),
]
for a, b, cc in CHECKS:
    print(f"  {a:<50} {b:<26} {cc}")

print("\n" + "=" * 104)
print("МОНТАЖ/ДЕМОНТАЖ УСТАНОВКИ ГНБ (ПОС п.8.5.5 требует)")
print("=" * 104)
for code in ("04-01-079-02", "04-01-080-02"):
    r2 = c.execute("""SELECT name,unit,price_cost,price_salary,price_machines,price_materials
                      FROM rates WHERE code=? AND base_type='ФЕР-2020'""", (code,)).fetchone()
    print(f"  {code}: {r2['name'][:70]}")
    print(f"     ед: {r2['unit']} | ПЗ={r2['price_cost']}")

print("\n" + "=" * 104)
print("ГЕРМЕТИЗАЦИЯ КОНЦОВ ТРУБЫ — есть ли норма")
print("=" * 104)
for pat in ("%герметизац%труб%", "%герметизац%канал%", "%заглушк%труб%"):
    rows = c.execute("""SELECT code,base_type,name,unit,price_cost FROM rates
                        WHERE name LIKE ? AND base_type IN ('ФЕР-2020','ФЕРм-2020') LIMIT 4""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for x in rows:
        print(f"   {x['code']:<14} {x['unit']:<10} ПЗ={x['price_cost']:>8} | {x['name'][:60]}")

print("\n" + "=" * 104)
print("ЗИМНИК: сколько стоит СОДЕРЖАНИЕ (ПОС п.8.6 — постоянное уплотнение, очистка)")
print("=" * 104)
for pat in ("%содержан%дорог%", "%очистк%снег%", "%снегоочист%", "%патрульн%"):
    rows = c.execute("""SELECT code,base_type,name,unit,price_cost FROM rates
                        WHERE name LIKE ? AND base_type='ФЕР-2020' LIMIT 5""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for x in rows:
        print(f"   {x['code']:<14} {x['unit']:<12} ПЗ={x['price_cost']:>8} | {x['name'][:66]}")
