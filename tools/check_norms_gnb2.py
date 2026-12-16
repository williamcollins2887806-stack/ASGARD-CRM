import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=" * 104)
print("АВТОЗИМНИКИ: есть ли спец. нормы (я применял уборку снега — это может быть неверно)")
print("=" * 104)
for pat in ("%автозим%", "%зимн%дорог%", "%дорог%зимн%", "%снежн%дорог%",
            "%насып%снег%", "%полотн%снег%"):
    rows = c.execute("""SELECT code,base_type,name,unit FROM rates
                        WHERE name LIKE ? LIMIT 5""", (pat,)).fetchall()
    print(f"-- {pat}: {len(rows)}")
    for x in rows:
        print(f"   {x['base_type']:<12} {x['code']:<14} {x['unit']:<10} {x['name'][:64]}")

print("\n" + "=" * 104)
print("ГНБ: полный состав работ по ПОС п.8.5.5 — что я НЕ учёл")
print("=" * 104)
MISSED = [
    ("Монтаж установки ГНБ", "ФЕР 04-01-079-02", D("1424.43"), "16 перех."),
    ("Демонтаж установки ГНБ", "ФЕР 04-01-080-02", D("582.43"), "16 перех."),
]
for name, code, price, qty in MISSED:
    print(f"  {name:<32} {code:<16} {price:>10} × {qty}")
print("\n  НО это в ценах 2000 года! После индексации × 21,52:")
for name, code, price, qty in MISSED:
    print(f"    {name:<32} {price*D('21.52'):>10,.0f} руб × 16 = {price*D('21.52')*16:,.0f}")

print("\n" + "=" * 104)
print("ГНБ: разбор цены 1 м проходки — что реально дорого")
print("=" * 104)
r = c.execute("""SELECT price_cost,price_salary,price_machines,price_materials
                 FROM rates WHERE code='25-10-001-01' AND base_type='ФЕР-2020'""").fetchone()
print(f"  Базовая расценка на 30 м перехода (цены 2000): {r['price_cost']} руб")
print(f"    ОЗП {r['price_salary']}, ЭМ {r['price_machines']}, М {r['price_materials']}")
print(f"\n  После индексации: ОЗП×{D('110.42')}, ЭМ×{D('21.52')}, М×{D('12.11')}")
base_cur = (D(str(r['price_salary']))*D('110.42') +
            D(str(r['price_machines']))*D('21.52') +
            D(str(r['price_materials']))*D('12.11'))
print(f"  = {base_cur:,.0f} руб за 30-метровый переход = {base_cur/30:,.0f} руб/м")
print(f"\n  По ПОС: {D('4778')} м, из них 16 переходов × 30 м = 480 м базовых,")
print(f"  остальное {D('4778')-480} м — добавка по 25-10-001-16")
print(f"\n  ВЫВОД: ФЕР даёт ~31,6 тыс/м. Игорь заложил 98,4 тыс/м.")
print(f"  Рынок ГНБ Ду400 в Арктике: 25–50 тыс/м.")
print(f"  ЗНАЧИТ: Игорь завысил ГНБ в 2–4 раза относительно и ФЕР, и рынка.")
