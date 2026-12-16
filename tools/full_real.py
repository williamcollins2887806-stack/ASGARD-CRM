# -*- coding: utf-8 -*-
"""Полный пересчёт трёх фронтов по реальным ставкам ЯНАО + влияние на сделку."""
import json, os, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
HERE = os.path.dirname(os.path.abspath(__file__))
R = json.load(open(os.path.join(HERE, "_realrates.json"), encoding="utf-8"))
M = D("1000000"); n = lambda v: D(str(v))
DT = D("85")

def transheya(zp, pk, km=D("143.3"), days=D("58")):
    """Траншея по схеме колонн: 4 бульдозера-болотохода с траншеекопателем, 2 К700, 40 чел."""
    # материк: болотоход с навесным 44000/смена, К700 17000/смена
    rent = D(4) * D("44000") * pk * days + D(2) * D("17000") * pk * days
    fuel = (D(4) * D("42") + D(2) * D("35")) * D("10") * days * DT
    vagony = D(6) * D("3200") * pk * days
    gen = D(2) * D("2400") * pk * days
    pay = D(40) * zp * days
    tax = pay * D("0.4966")
    food = D(40) * days * D("2500")
    live = D(40) * days * D("800")
    seyanie = D("12000000") * pk / D("2.2")
    direct = rent + fuel + vagony + gen + pay + tax + food + live + seyanie
    nr = direct * D("0.15")
    cost = direct + nr
    price = cost * D("1.30")
    return dict(rent=rent, fuel=fuel, vagony=vagony + gen, pay=pay, tax=tax,
                side=food + live, seyanie=seyanie, direct=direct, nr=nr,
                cost=cost, price=price, per_km=price / km, days=days, km=km)

print("=" * 116)
print("ТРАНШЕЯ ПО СХЕМЕ ИГОРЯ — ПЕРЕСЧЁТ ПО РЕАЛЬНЫМ СТАВКАМ")
print("=" * 116)
TV = {}
for lbl, zp, pk in [("БАЗА: ЗП 12 000, аренда ×2,2", D("12000"), D("2.2")),
                    ("ЖЁСТКО: ЗП 15 000, аренда ×2,5", D("15000"), D("2.5"))]:
    t = transheya(zp, pk)
    TV[lbl] = t
    print(f"\n{lbl}")
    print(f"  аренда + вагоны       {t['rent']+t['vagony']:>16,.0f}")
    print(f"  ГСМ                   {t['fuel']:>16,.0f}")
    print(f"  ФОТ 40 чел × {t['days']} дн  {t['pay']:>16,.0f}")
    print(f"  налоги                {t['tax']:>16,.0f}")
    print(f"  питание + быт         {t['side']:>16,.0f}")
    print(f"  просеивание грунта    {t['seyanie']:>16,.0f}")
    print(f"  прямые                {t['direct']:>16,.0f}")
    print(f"  накладные 15 %        {t['nr']:>16,.0f}")
    print(f"  СЕБЕСТОИМОСТЬ         {t['cost']:>16,.0f}   ({t['cost']/t['km']/M:,.2f} млн/км)")
    print(f"  ЦЕНА +30 %            {t['price']:>16,.0f}   ({t['per_km']/M:,.2f} млн/км)")

print("\n" + "=" * 116)
print("СВОДКА: ТРИ ФРОНТА ПО РЕАЛЬНЫМ СТАВКАМ")
print("=" * 116)
print(f"{'Вариант':<28}{'ГНБ':>12}{'Зимник':>12}{'Траншея':>12}{'ИТОГО':>14}{'Игорь':>12}")
print("-" * 92)
for lbl in R["variants"]:
    g = n(R["variants"][lbl]["gnb"]["price"])
    z = n(R["variants"][lbl]["zim"]["price"])
    t = TV[lbl]["price"]
    print(f"{lbl:<28}{g/M:>12,.1f}{z/M:>12,.1f}{t/M:>12,.1f}{g/M+z/M+t/M:>14,.1f}"
          f"{'-':>12}")

print("\n" + "=" * 116)
print("ГЛАВНЫЙ ВЫВОД")
print("=" * 116)
base = "БАЗА: ЗП 12 000, аренда ×2,2"
hard = "ЖЁСТКО: ЗП 15 000, аренда ×2,5"
for lbl in (base, hard):
    g = n(R["variants"][lbl]["gnb"]["price"])
    z = n(R["variants"][lbl]["zim"]["price"])
    print(f"\n{lbl}")
    print(f"  Зимник:  расчёт {z/M:,.1f} млн vs Игорь 420,0  → "
          f"{'Игорь ЗАВЫСИЛ' if D('420000000') > z else 'Игорь ДЕШЕВЛЕ расчёта'}"
          f" на {abs(D('420000000')-z)/M:,.1f} млн")
    print(f"  ГНБ:     расчёт {g/M:,.1f} млн vs Игорь 470,0  → "
          f"{'Игорь ЗАВЫСИЛ' if D('470000000') > g else 'Игорь ДЕШЕВЛЕ'}"
          f" на {abs(D('470000000')-g)/M:,.1f} млн (×{D('470000000')/g:.2f})")

print("\n" + "=" * 116)
print("СДЕЛКА ПРИ РЕАЛЬНЫХ СТАВКАХ")
print("=" * 116)
PRICE_NO = D("1630000000") / D("1.22")
OURS = D("302737094")     # городок + кабель + ПНР + общие (в этом сценарии траншея у Игоря)

def pack(d):
    from decimal import ROUND_HALF_UP
    z = D(d * D("0.06")).quantize(D("0.01"), rounding=ROUND_HALF_UP)
    p = D((d + z) * D("0.02")).quantize(D("0.01"), rounding=ROUND_HALF_UP)
    return d + z + p

cases = []
for lbl in (base, hard):
    g = n(R["variants"][lbl]["gnb"]["price"])
    z = n(R["variants"][lbl]["zim"]["price"])
    t = TV[lbl]["price"]
    cases.append((f"{lbl}: все три по расчёту", g + z + t))
cases.append(("Игорь: зимник 420 (норма) + ГНБ по расчёту + траншея", D("420000000") + n(R["variants"][base]["gnb"]["price"]) + TV[base]["price"]))
cases.append(("Игорь как есть: 890 + траншея 62", D("890000000") + D("62090143")))

print(f"{'Сценарий':<58}{'Субы':>12}{'Есть':>12}{'Надо':>12}{'Итог':>14}")
print("-" * 108)
for nm, sub in cases:
    have = PRICE_NO - sub
    t = TV[base]["price"] if "все три" in nm else D("62090143")
    need = pack(OURS + t) if "как есть" not in nm else pack(OURS + D("62090143"))
    print(f"{nm:<58}{sub/M:>12,.1f}{have/M:>12,.1f}{need/M:>12,.1f}{(have-need)/M:>+14,.1f}")

json.dump(dict(
    transheya={k: {kk: str(vv) for kk, vv in v.items()} for k, v in TV.items()},
    variants=R["variants"], needed_rent_k=R["needed_rent_k"],
    cases=[[a, str(b)] for a, b in cases],
), open(os.path.join(HERE, "_full_real.json"), "w", encoding="utf-8"),
    ensure_ascii=False, indent=2)
print(f"\nwrote _full_real.json")
