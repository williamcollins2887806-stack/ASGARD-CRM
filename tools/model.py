# -*- coding: utf-8 -*-
"""
ЕДИНАЯ МОДЕЛЬ для отчёта директору.
Арена ×2, зарплата 12 000 ₽/смену (это ×2 к материковым 6 000).
ГНБ 420 и зимник 470 — С НДС. Без НДС = /1,22.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
HERE = os.path.dirname(os.path.abspath(__file__))
M = D("1000000")
DT = D("85")
NDS = D("1.22")

# ---------------------------------------------------------------- СТАВКИ ×2
BASE = {  # материковые ставки аренды с экипажем, ₽/смена
    "К700": D("17000"), "бульдозер_болот": D("44000"), "бульдозер": D("30000"),
    "экскаватор_25": D("33000"), "экскаватор_065": D("24000"), "вагон": D("3200"),
    "топливозаправщик": D("14000"), "трэкол": D("17000"), "автоцистерна": D("15000"),
    "кран_25": D("28000"), "тягач_полуприцеп": D("19000"), "вахтовый_автобус": D("16500"),
    "илосос": D("21000"),
}
LPH = {"К700": D("35"), "бульдозер_болот": D("42"), "бульдозер": D("36"),
       "экскаватор_25": D("38"), "экскаватор_065": D("26"), "вагон": D("2"),
       "топливозаправщик": D("15"), "трэкол": D("28"), "автоцистерна": D("26"),
       "кран_25": D("22"), "тягач_полуприцеп": D("26"), "вахтовый_автобус": D("22"),
       "илосос": D("24")}
RK = D("2.0")        # аренда ×2
ZP = D("12000")      # зарплата ×2 к материковым 6 000
FOOD = D("2500"); LIVE = D("800"); TICKET = D("48000")
NR_PCT = D("0.15"); MAR_PCT = D("0.30"); TAX = D("0.4966")

def tech(name, cnt, days):
    rent = D(cnt) * BASE[name] * RK * D(days)
    fuel = D(cnt) * LPH[name] * D("10") * D(days) * DT
    return rent, fuel

# ================================================================ ЗИМНИК
print("=" * 118)
print("ЗИМНИК — СЕБЕСТОИМОСТЬ ПРИ АРЕНДЕ ×2 И ЗП 12 000")
print("=" * 118)
ZB = [("К700", 4, 40), ("бульдозер_болот", 2, 40), ("вагон", 3, 40),
      ("топливозаправщик", 1, 40), ("трэкол", 4, 35), ("автоцистерна", 4, 35),
      ("кран_25", 1, 21), ("тягач_полуприцеп", 1, 21), ("бульдозер", 1, 21),
      ("экскаватор_25", 2, 80), ("тягач_полуприцеп", 5, 80),
      ("экскаватор_25", 2, 60), ("вагон", 2, 60)]
zr = D("0"); zf = D("0")
print(f"{'Блок':<40}{'Аренда':>14}{'ГСМ':>14}")
print("-" * 70)
for nm, c, d in ZB:
    r, f = tech(nm, c, d)
    zr += r; zf += f
    print(f"{nm} × {c}, {d} дн{'':<16}{r:>14,.0f}{f:>14,.0f}")
print("-" * 70)
print(f"{'ИТОГО':<40}{zr:>14,.0f}{zf:>14,.0f}")
z_mat = (D("7900") * D("480") + D("3920") * D("900") + D("62") * D("4") * D("32000")
         + D("62") * D("46000") + D("7") * D("200000"))
z_crew = [(D("12"), D("40")), (D("16"), D("35")), (D("5"), D("21")),
          (D("16"), D("80")), (D("12"), D("60")), (D("6"), D("120"))]
z_md = sum(c * d for c, d in z_crew)
z_pay = z_md * ZP
z_tax = z_pay * TAX
z_food = z_md * FOOD
z_live = z_md * LIVE
z_tk = D("34") * 2 * 2 * TICKET
z_soder = D("16500000") * D("1.4") * 2
z_mob = D("28000000")
z_dir = zr + zf + z_mat + z_pay + z_tax + z_food + z_live + z_tk + z_soder + z_mob
z_nr = z_dir * NR_PCT
Z_COST = z_dir + z_nr
Z_PRICE = Z_COST * (1 + MAR_PCT)
print(f"\nматериалы              {z_mat:>14,.0f}")
print(f"ФОТ {z_md:,.0f} ч-дн × 12 000 {z_pay:>14,.0f}")
print(f"налоги                 {z_tax:>14,.0f}")
print(f"питание + быт + вахта  {z_food+z_live+z_tk:>14,.0f}")
print(f"содержание + мобилиз.  {z_soder+z_mob:>14,.0f}")
print(f"ПРЯМЫЕ                 {z_dir:>14,.0f}")
print(f"накладные 15 %         {z_nr:>14,.0f}")
print(f"СЕБЕСТОИМОСТЬ          {Z_COST:>14,.0f}  ({Z_COST/D('120')/M:,.2f} млн/км)")
print(f"ЦЕНА +30 %             {Z_PRICE:>14,.0f}  ({Z_PRICE/D('120')/M:,.2f} млн/км)")

Z_IG = D("470000000") / NDS
print(f"\nИгорь 470 млн С НДС    {Z_IG:>14,.0f} без НДС  ({Z_IG/D('120')/M:,.2f} млн/км)")
print(f"РАЗНИЦА                {Z_IG-Z_PRICE:>+14,.0f}  (×{Z_IG/Z_PRICE:.2f})")

# ================================================================ ГНБ
print("\n" + "=" * 118)
print("ГНБ — СЕБЕСТОИМОСТЬ ПРИ АРЕНДЕ ×2 И ЗП 12 000")
print("=" * 118)
GT = [("ГНБ 100Т", 1, D("1400000")), ("ГНБ 50Т", 1, D("1000000")),
      ("Экскаватор 0,65", 1, D("520000")), ("Илосос", 1, D("380000")),
      ("Вахтовый автобус", 1, D("300000")), ("Тягач", 1, D("400000"))]
MON = D("4")
gr = sum(D(c) * r * RK * MON for _, c, r in GT)
gf = D("2") * D("45") * D("12") * D("30") * MON * DT
gm = (D("118.2") * D("26000") + D("4.8") * D("340000") + D("4778") * 2 * D("860")
      + D("62") * D("46000") + D("62") * D("9000") + D("3800000"))
g_md = D("8") * D("120")
g_pay = g_md * ZP * D("1.15")
g_tax = g_pay * TAX
g_side = g_md * (FOOD + LIVE)
g_tk = D("8") * 2 * 2 * TICKET
g_mob = D("32000000")
g_dir = gr + gf + gm + g_pay + g_tax + g_side + g_tk + g_mob
g_nr = g_dir * NR_PCT
G_COST = g_dir + g_nr
G_PRICE = G_COST * (1 + MAR_PCT)
print(f"аренда 6 единиц × 4 мес  {gr:>14,.0f}")
print(f"ГСМ                      {gf:>14,.0f}")
print(f"материалы                {gm:>14,.0f}")
print(f"ФОТ 960 ч-дн             {g_pay:>14,.0f}")
print(f"налоги                   {g_tax:>14,.0f}")
print(f"питание+быт+вахта        {g_side+g_tk:>14,.0f}")
print(f"мобилизация              {g_mob:>14,.0f}")
print(f"ПРЯМЫЕ                   {g_dir:>14,.0f}")
print(f"накладные 15 %           {g_nr:>14,.0f}")
print(f"СЕБЕСТОИМОСТЬ            {G_COST:>14,.0f}  ({G_COST/D('4778'):,.0f} ₽/м)")
print(f"ЦЕНА +30 %               {G_PRICE:>14,.0f}  ({G_PRICE/D('4778'):,.0f} ₽/м)")

G_IG = D("420000000") / NDS
print(f"\nИгорь 420 млн С НДС      {G_IG:>14,.0f} без НДС  ({G_IG/D('4778'):,.0f} ₽/м)")
print(f"РАЗНИЦА                  {G_IG-G_PRICE:>+14,.0f}  (×{G_IG/G_PRICE:.2f})")

# ================================================================ ТРАНШЕЯ
print("\n" + "=" * 118)
print("ТРАНШЕЯ ПО СХЕМЕ ИГОРЯ — СЕБЕСТОИМОСТЬ")
print("=" * 118)
DAYS = D("58"); KM = D("143.3")
tr = (D(4) * BASE["бульдозер_болот"] * RK * DAYS + D(2) * BASE["К700"] * RK * DAYS
      + D(6) * BASE["вагон"] * RK * DAYS)
tf = (D(4) * LPH["бульдозер_болот"] + D(2) * LPH["К700"]) * D("10") * DAYS * DT
t_pay = D(40) * ZP * DAYS
t_tax = t_pay * TAX
t_side = D(40) * DAYS * (FOOD + LIVE)
t_sey = D("12000000") * RK / D("2.2")
t_dir = tr + tf + t_pay + t_tax + t_side + t_sey
t_nr = t_dir * NR_PCT
T_COST = t_dir + t_nr
T_PRICE = T_COST * (1 + MAR_PCT)
print(f"аренда + вагоны          {tr:>14,.0f}")
print(f"ГСМ                      {tf:>14,.0f}")
print(f"ФОТ 40 чел × 58 дн       {t_pay:>14,.0f}")
print(f"налоги                   {t_tax:>14,.0f}")
print(f"питание + быт            {t_side:>14,.0f}")
print(f"просеивание грунта       {t_sey:>14,.0f}")
print(f"ПРЯМЫЕ                   {t_dir:>14,.0f}")
print(f"накладные 15 %           {t_nr:>14,.0f}")
print(f"СЕБЕСТОИМОСТЬ            {T_COST:>14,.0f}  ({T_COST/KM/M:,.2f} млн/км)")
print(f"ЦЕНА +30 %               {T_PRICE:>14,.0f}  ({T_PRICE/KM/M:,.2f} млн/км)")

# ================================================================ СВОД
print("\n" + "=" * 118)
print("СВОДКА: СУБЧИКИ")
print("=" * 118)
print(f"{'':<26}{'Себес':>14}{'+30 %':>14}{'Игорь б/НДС':>16}{'Разница':>14}")
print("-" * 84)
print(f"{'ГНБ 420 с НДС':<26}{G_COST/M:>14,.1f}{G_PRICE/M:>14,.1f}{G_IG/M:>16,.1f}{(G_IG-G_PRICE)/M:>+14,.1f}")
print(f"{'Зимник 470 с НДС':<26}{Z_COST/M:>14,.1f}{Z_PRICE/M:>14,.1f}{Z_IG/M:>16,.1f}{(Z_IG-Z_PRICE)/M:>+14,.1f}")
print("-" * 84)
print(f"{'ИТОГО':<26}{(G_COST+Z_COST)/M:>14,.1f}{(G_PRICE+Z_PRICE)/M:>14,.1f}"
      f"{(G_IG+Z_IG)/M:>16,.1f}{((G_IG+Z_IG)-(G_PRICE+Z_PRICE))/M:>+14,.1f}")

json.dump(dict(
    zim=dict(rent=str(zr), fuel=str(zf), mat=str(z_mat), pay=str(z_pay), tax=str(z_tax),
             food=str(z_food), live=str(z_live), tickets=str(z_tk), soder=str(z_soder),
             mob=str(z_mob), direct=str(z_dir), nr=str(z_nr), cost=str(Z_COST),
             price=str(Z_PRICE), igor_no=str(Z_IG), mdays=str(z_md)),
    gnb=dict(rent=str(gr), fuel=str(gf), mat=str(gm), pay=str(g_pay), tax=str(g_tax),
             side=str(g_side), tickets=str(g_tk), mob=str(g_mob), direct=str(g_dir),
             nr=str(g_nr), cost=str(G_COST), price=str(G_PRICE),
             igor_no=str(G_IG), mdays=str(g_md)),
    transheya=dict(rent=str(tr), fuel=str(tf), pay=str(t_pay), tax=str(t_tax),
                   side=str(t_side), seyanie=str(t_sey), direct=str(t_dir),
                   nr=str(t_nr), cost=str(T_COST), price=str(T_PRICE),
                   km=str(KM), days=str(DAYS)),
    rates=dict(rent_k=str(RK), zp=str(ZP), dt=str(DT)),
), open(os.path.join(HERE, "_model.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print(f"\nwrote _model.json")
