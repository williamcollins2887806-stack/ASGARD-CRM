# -*- coding: utf-8 -*-
"""
ПЕРЕСЧЁТ по реальным ставкам ЯНАО 2027:
  • зарплата 12 000 ₽/смену (база) и 15 000 ₽/смену (жёсткий вариант)
  • аренда техники ×2,2 (база) и ×2,5 (жёсткий) к материковым ставкам
Проверяю: выходят ли 470 и 420 хотя бы при таких ставках.
"""
import json, os, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
HERE = os.path.dirname(os.path.abspath(__file__))
M = D("1000000")
DT = D("85")          # дизель ЯНАО 2027 с доставкой (было 78 — тоже занижено)

# материковые ставки аренды с экипажем, ₽/смена
BASE = {
    "К700": D("17000"), "бульдозер_болот": D("44000"), "бульдозер": D("30000"),
    "экскаватор_25": D("33000"), "экскаватор_065": D("24000"), "вагон": D("3200"),
    "топливозаправщик": D("14000"), "трэкол": D("17000"), "автоцистерна": D("15000"),
    "кран_25": D("28000"), "тягач_полуприцеп": D("19000"), "вахтовый_автобус": D("16500"),
    "илосос": D("21000"),
}
LPH = {  # литров в час
    "К700": D("35"), "бульдозер_болот": D("42"), "бульдозер": D("36"),
    "экскаватор_25": D("38"), "экскаватор_065": D("26"), "вагон": D("2"),
    "топливозаправщик": D("15"), "трэкол": D("28"), "автоцистерна": D("26"),
    "кран_25": D("22"), "тягач_полуприцеп": D("26"), "вахтовый_автобус": D("22"),
    "илосос": D("24"),
}
# состав зимнего пакета: (ресурс, количество, дней)
ZIM_BLOCKS = [
    ("К700", 4, 40), ("бульдозер_болот", 2, 40), ("вагон", 3, 40),
    ("топливозаправщик", 1, 40), ("трэкол", 4, 35), ("автоцистерна", 4, 35),
    ("кран_25", 1, 21), ("тягач_полуприцеп", 1, 21), ("бульдозер", 1, 21),
    ("экскаватор_25", 2, 80), ("тягач_полуприцеп", 5, 80),
    ("экскаватор_25", 2, 60), ("вагон", 2, 60),
]
GNB_TECH = [  # (название, установок, ₽/мес материковая аренда)
    ("ГНБ 100Т", 1, D("1400000")), ("ГНБ 50Т", 1, D("1000000")),
    ("Экскаватор 0,65", 1, D("520000")), ("Илосос", 1, D("380000")),
    ("Вахтовый автобус", 1, D("300000")), ("Тягач", 1, D("400000")),
]

def calc(zp, rent_k, food=D("2500"), live=D("800"), ticket=D("48000"),
         months_window=D("4")):
    """Возвращает себестоимость и цену с маржой 30 %."""
    # ---- зимник: техника
    rent = D("0"); fuel = D("0")
    for res, cnt, days in ZIM_BLOCKS:
        rent += D(cnt) * BASE[res] * rent_k * D(days)
        fuel += D(cnt) * LPH[res] * D("10") * D(days) * DT
    # материалы
    mat = (D("7900") * D("480") + D("3920") * D("900") + D("62") * D("4") * D("32000")
           + D("62") * D("46000") + D("7") * D("200000"))
    # люди
    crew = [(D("12"), D("40")), (D("16"), D("35")), (D("5"), D("21")),
            (D("16"), D("80")), (D("12"), D("60")), (D("6"), D("120"))]
    mdays = sum(c * d for c, d in crew)
    pay = mdays * zp
    tax = pay * D("0.4966")
    food_s = mdays * food
    live_s = mdays * live
    tickets = D("34") * 2 * 2 * ticket
    soder = D("16500000") * D("1.4") * 2      # содержание дороже на 40 %
    mob = D("28000000") * rent_k / D("2.2")
    z_dir = rent + fuel + mat + pay + tax + food_s + live_s + tickets + soder + mob
    z_nr = z_dir * D("0.15")
    z_cost = z_dir + z_nr
    z_price = z_cost * D("1.30")

    # ---- ГНБ
    g_rent = sum(D(c) * r * rent_k * months_window for _, c, r in GNB_TECH)
    g_fuel = D("2") * D("45") * D("12") * D("30") * months_window * DT
    g_mat = (D("118.2") * D("26000") + D("4.8") * D("340000")
             + D("4778") * 2 * D("860") + D("62") * D("46000")
             + D("62") * D("9000") + D("3800000"))
    g_mdays = D("8") * D("120")
    g_pay = g_mdays * zp * D("1.15")   # ГНБ-специалисты дороже на 15 %
    g_tax = g_pay * D("0.4966")
    g_side = g_mdays * (food + live)
    g_tk = D("8") * 2 * 2 * ticket
    g_mob = D("32000000") * rent_k / D("2.2")
    g_dir = g_rent + g_fuel + g_mat + g_pay + g_tax + g_side + g_tk + g_mob
    g_nr = g_dir * D("0.15")
    g_cost = g_dir + g_nr
    g_price = g_cost * D("1.30")

    return dict(zim=dict(rent=rent, fuel=fuel, mat=mat, pay=pay, tax=tax,
                         food=food_s, live=live_s, tickets=tickets, soder=soder,
                         mob=mob, direct=z_dir, nr=z_nr, cost=z_cost, price=z_price,
                         mdays=mdays),
                gnb=dict(rent=g_rent, fuel=g_fuel, mat=g_mat, pay=g_pay, tax=g_tax,
                         side=g_side, tickets=g_tk, mob=g_mob, direct=g_dir,
                         nr=g_nr, cost=g_cost, price=g_price, mdays=g_mdays))

print("=" * 116)
print("ПЕРЕСЧЁТ ПО РЕАЛЬНЫМ СТАВКАМ ЯНАО")
print("=" * 116)
print(f"Дизель {DT} ₽/л (было 78). Аренда ×2,2. Зарплата 12 000 ₽/смену (было 3 800).")
print(f"Питание 2 500 ₽/чел-дн (было 1 800). Бытовые 800. Билет 48 000.\n")

V = {}
for label, zp, rk in [("БАЗА: ЗП 12 000, аренда ×2,2", D("12000"), D("2.2")),
                      ("ЖЁСТКО: ЗП 15 000, аренда ×2,5", D("15000"), D("2.5"))]:
    r = calc(zp, rk)
    V[label] = r
    print("=" * 116)
    print(label)
    print("=" * 116)
    z, g = r["zim"], r["gnb"]
    print(f"ЗИМНИК:")
    print(f"  аренда            {z['rent']:>16,.0f}")
    print(f"  ГСМ               {z['fuel']:>16,.0f}")
    print(f"  материалы         {z['mat']:>16,.0f}")
    print(f"  ФОТ ({z['mdays']:,.0f} ч-дн) {z['pay']:>14,.0f}")
    print(f"  налоги            {z['tax']:>16,.0f}")
    print(f"  питание+быт+вахта {z['food']+z['live']+z['tickets']:>16,.0f}")
    print(f"  содержание+моб.   {z['soder']+z['mob']:>16,.0f}")
    print(f"  прямые            {z['direct']:>16,.0f}")
    print(f"  накладные 15 %    {z['nr']:>16,.0f}")
    print(f"  СЕБЕСТОИМОСТЬ     {z['cost']:>16,.0f}   ({z['cost']/D('120')/M:,.2f} млн/км)")
    print(f"  ЦЕНА +30 %        {z['price']:>16,.0f}   ({z['price']/D('120')/M:,.2f} млн/км)")
    print(f"  Игорь 420 млн     {'завышено ×' if D('420000000') > z['price'] else 'ниже ×'}"
          f"{D('420000000')/z['price']:.2f}")
    print(f"\nГНБ:")
    print(f"  аренда            {g['rent']:>16,.0f}")
    print(f"  ГСМ               {g['fuel']:>16,.0f}")
    print(f"  материалы         {g['mat']:>16,.0f}")
    print(f"  ФОТ ({g['mdays']:,.0f} ч-дн) {g['pay']:>14,.0f}")
    print(f"  налоги            {g['tax']:>16,.0f}")
    print(f"  питание+быт+вахта {g['side']+g['tickets']:>16,.0f}")
    print(f"  мобилизация       {g['mob']:>16,.0f}")
    print(f"  прямые            {g['direct']:>16,.0f}")
    print(f"  накладные 15 %    {g['nr']:>16,.0f}")
    print(f"  СЕБЕСТОИМОСТЬ     {g['cost']:>16,.0f}   ({g['cost']/D('4778'):,.0f} ₽/м)")
    print(f"  ЦЕНА +30 %        {g['price']:>16,.0f}   ({g['price']/D('4778'):,.0f} ₽/м)")
    print(f"  Игорь 470 млн     завышено ×{D('470000000')/g['price']:.2f}")
    print(f"\n  ИТОГО себестоимость {g['cost']+z['cost']:>16,.0f}")
    print(f"  ИТОГО цена +30 %    {g['price']+z['price']:>16,.0f}")
    print(f"  Игорь платит        {D('890000000'):>16,.0f}")
    print(f"  ПЕРЕПЛАТА           {D('890000000')-g['price']-z['price']:>16,.0f}")
    print()

print("=" * 116)
print("СВОДКА")
print("=" * 116)
print(f"{'Вариант':<38}{'Себес':>14}{'+30 %':>14}{'Игорь':>14}{'Завыш.':>10}")
print("-" * 90)
for lbl, r in V.items():
    c = r['gnb']['cost'] + r['zim']['cost']
    p = r['gnb']['price'] + r['zim']['price']
    print(f"{lbl:<38}{c/M:>14,.1f}{p/M:>14,.1f}{D('890')/1:>14,.1f}"
          f"{D('890000000')/p:>9.2f}×")

# насколько надо поднять ставки, чтобы выйти на 890
print("\n" + "=" * 116)
print("СКОЛЬКО НУЖНО, ЧТОБЫ ОПРАВДАТЬ 890 МЛН")
print("=" * 116)
lo = D("0.5"); hi = D("12")
for _ in range(60):
    mid = (lo + hi) / 2
    r = calc(D("12000") * mid / D("2.2") if mid > D("2.2") else D("12000"),
             mid)
    tot = r['gnb']['price'] + r['zim']['price']
    if tot < D("890000000"):
        lo = mid
    else:
        hi = mid
print(f"При ЗП 12 000 ₽/смену нужен коэффициент аренды ×{hi:.2f}")
print(f"То есть аренда должна быть в {hi:.1f} раза выше материковой.")
print(f"Сейчас в ЯНАО реально ×2–2,5. Требуется ×{hi:.1f}. Такого рынка нет.")

json.dump({
    "variants": {k: dict(zim={kk: str(vv) for kk, vv in v["zim"].items()},
                         gnb={kk: str(vv) for kk, vv in v["gnb"].items()})
                 for k, v in V.items()},
    "needed_rent_k": str(hi),
    "dt": str(DT),
}, open(os.path.join(HERE, "_realrates.json"), "w", encoding="utf-8"),
    ensure_ascii=False, indent=2)
print(f"\nwrote _realrates.json")
