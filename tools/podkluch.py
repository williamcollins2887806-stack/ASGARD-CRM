# -*- coding: utf-8 -*-
"""
ПРОВЕРКА ГИПОТЕЗЫ: 470 (ГНБ) и 420 (зимник) — это «под ключ, сами себя возят,
кормят, обеспечивают + маржа 30 %». Считаю ровно так, максимально в пользу субчика.
Если и при этом не выходит — цифры завышены.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
HERE = os.path.dirname(os.path.abspath(__file__))
M = D("1000000")

# ---------------------------------------------------------------- СТАВКИ
DT = D("78")                 # дизель ЯНАО с доставкой
RATE = {                     # аренда/владение, ₽/смена (10 ч)
    "К700": D("27000"), "бульдозер_болот": D("45000"), "бульдозер": D("38000"),
    "экскаватор_25": D("42000"), "экскаватор_065": D("32000"), "вагон": D("5000"),
    "топливозаправщик": D("18000"), "трэкол": D("22000"), "автоцистерна": D("20000"),
    "кран_25": D("35000"), "тягач_полуприцеп": D("24000"), "вахтовый_автобус": D("20000"),
    "илосос": D("26000"),
}
FOOD = D("1800")             # питание, ₽/чел-день (столовая на объекте)
LIVE = D("600")              # бытовые, вода, стирка, ₽/чел-день (вагон свой)
TICKET = D("42000")          # Тюмень → Бованенково, авиа, в одну сторону

def rent_fuel(name, cnt, days, lph):
    rent = D(cnt) * RATE[name] * D(days)
    fuel = D(cnt) * lph * D("10") * D(days) * DT
    return rent, fuel

# ================================================================ ЗИМНИК
print("=" * 114)
print("ЗИМНИК 120 КМ — ПОД КЛЮЧ, СУБЧИК САМ СЕБЯ ОБЕСПЕЧИВАЕТ")
print("=" * 114)
B = []
B.append(("К700 × 4, дорога, 40 дн", *rent_fuel("К700", 4, 40, D("35"))))
B.append(("Бульдозер болотоход × 2, 40 дн", *rent_fuel("бульдозер_болот", 2, 40, D("42"))))
B.append(("Вагоны × 3, 40 дн", D(3) * RATE["вагон"] * 40, D("0")))
B.append(("Топливозаправщик × 1, 40 дн", *rent_fuel("топливозаправщик", 1, 40, D("15"))))
B.append(("Трэкол × 4, переправы, 35 дн", *rent_fuel("трэкол", 4, 35, D("28"))))
B.append(("Автоцистерна × 4, 35 дн", *rent_fuel("автоцистерна", 4, 35, D("26"))))
B.append(("Кран 25 т × 1, переходы, 21 дн", *rent_fuel("кран_25", 1, 21, D("22"))))
B.append(("Тягач × 1, переходы, 21 дн", *rent_fuel("тягач_полуприцеп", 1, 21, D("26"))))
B.append(("Бульдозер × 1, переходы, 21 дн", *rent_fuel("бульдозер", 1, 21, D("36"))))
B.append(("Экскаватор × 2, карьер, 80 дн", *rent_fuel("экскаватор_25", 2, 80, D("38"))))
B.append(("Тягачи × 5, развозка песка, 80 дн", *rent_fuel("тягач_полуприцеп", 5, 80, D("26"))))
B.append(("Экскаватор 25 т × 2, КОТ, 60 дн", *rent_fuel("экскаватор_25", 2, 60, D("38"))))
B.append(("Вагоны × 2, КОТ, 60 дн", D(2) * RATE["вагон"] * 60, D("0")))

rent = sum(x[1] for x in B); fuel = sum(x[2] for x in B)
print(f"{'Блок':<42}{'Аренда':>14}{'ГСМ':>14}")
print("-" * 70)
for nm, r_, f_ in B:
    print(f"{nm:<42}{r_:>14,.0f}{f_:>14,.0f}")
print("-" * 70)
print(f"{'ИТОГО ТЕХНИКА':<42}{rent:>14,.0f}{fuel:>14,.0f}")

# материалы
bigbag = D("7900") * D("420")
pesok = D("3920") * D("800")
plit = D("62") * D("4") * D("28000")
kot = D("62") * D("42000")
pereh = D("7") * D("180000")
MAT = bigbag + pesok + plit + kot + pereh
print(f"\nМатериалы (бигбэги, песок, плиты, КОТ): {MAT:,.0f}")

# люди
CREW = [("Машинисты, дорога", D("12"), D("40")), ("Переправы", D("16"), D("35")),
        ("Переходы", D("5"), D("21")), ("Карьер и развозка", D("16"), D("80")),
        ("КОТ", D("12"), D("60")), ("ИТР, мастера, геодезисты", D("6"), D("120"))]
PAY = sum(c * D("3800") * d for _, c, d in CREW)
MANDAYS = sum(c * d for _, c, d in CREW)
TAX = PAY * D("0.4966")
print(f"ФОТ: {PAY:,.0f}  ({MANDAYS:,.0f} чел-дней)")
print(f"Налоги на ФОТ: {TAX:,.0f}")

# самообеспечение
FOOD_S = MANDAYS * FOOD
LIVE_S = MANDAYS * LIVE
SHIFTS_PPL = D("34")
TICKETS = SHIFTS_PPL * 2 * 2 * TICKET      # 2 заезда, туда-обратно
print(f"Питание {MANDAYS:,.0f} чел-дн × 1 800: {FOOD_S:,.0f}")
print(f"Проживание/бытовые: {LIVE_S:,.0f}")
print(f"Доставка вахты 34 чел × 2 заезда × 2 конца: {TICKETS:,.0f}")

SODER = D("16500000") * 2
print(f"Содержание зимника 2 сезона: {SODER:,.0f}")
MOB = D("28000000")
print(f"Мобилизация техники на тралах: {MOB:,.0f}")

DIRECT = rent + fuel + MAT + PAY + TAX + FOOD_S + LIVE_S + TICKETS + SODER + MOB
print(f"\nПРЯМЫЕ: {DIRECT:,.0f}")

NR = DIRECT * D("0.15")           # накладные субчика в ЯНАО
print(f"Накладные 15 %: {NR:,.0f}")
COST = DIRECT + NR
print(f"СЕБЕСТОИМОСТЬ: {COST:,.0f}   ({COST/D('120')/M:,.2f} млн/км)")
MAR = COST * D("0.30")
print(f"Маржа 30 %: {MAR:,.0f}")
ZIM = COST + MAR
print(f"{'ЦЕНА ПОД КЛЮЧ С МАРЖОЙ 30 %':<34}{ZIM:>18,.0f}  ({ZIM/D('120')/M:,.2f} млн/км)")
print(f"{'ИГОРЬ ПЛАТИТ':<34}{D('420000000'):>18,.0f}  ({D('420000000')/D('120')/M:,.2f} млн/км)")
print(f"{'РАЗНИЦА':<34}{D('420000000')-ZIM:>18,.0f}  (×{D('420000000')/ZIM:.2f})")

# ================================================================ ГНБ
print("\n" + "=" * 114)
print("ГНБ 16 ПЕРЕХОДОВ / 4 778 М — ПОД КЛЮЧ")
print("=" * 114)
G = [("Установка ГНБ 100Т, аренда + экипаж", D("1"), D("2600000")),
     ("Установка ГНБ 50Т, аренда + экипаж", D("1"), D("1900000")),
     ("Экскаватор 0,65 м³", D("1"), D("750000")),
     ("Илосос (шлам)", D("1"), D("520000")),
     ("Вахтовый автобус", D("1"), D("380000")),
     ("Тягач с полуприцепом", D("1"), D("480000"))]
MONTHS = D("4")
gt = D("0")
print(f"{'Техника':<40}{'₽/мес':>14}{'Мес':>5}{'Сумма':>16}")
print("-" * 78)
for nm, c, r_ in G:
    v = c * r_ * MONTHS
    gt += v
    print(f"{nm:<40}{r_:>14,.0f}{MONTHS:>5}{v:>16,.0f}")
g_fuel = D("2") * D("45") * D("12") * D("30") * MONTHS * DT
gt += g_fuel
print(f"{'ГСМ установок':<40}{'':>14}{'':>5}{g_fuel:>16,.0f}")

gm = [("Бентонит 118,2 т", D("118.2") * D("24500")),
      ("Полимер 4,8 т", D("4.8") * D("320000")),
      ("Труба ПЭ 2 × 4 778 м", D("4778") * 2 * D("780")),
      ("КОТ 62 шт", D("62") * D("42000")),
      ("Люки, маркеры", D("62") * D("8500")),
      ("Пилотный инструмент", D("3800000"))]
GM = sum(v for _, v in gm)
print(f"\nМатериалы: {GM:,.0f}")

GP = D("8") * D("4200") * D("120")
GMAN = D("8") * D("120")
GTX = GP * D("0.4966")
GF = GMAN * FOOD
GL = GMAN * LIVE
GTK = D("8") * 2 * 2 * TICKET
print(f"ФОТ 8 чел × 120 дн: {GP:,.0f} | налоги {GTX:,.0f}")
print(f"Питание и быт {GMAN:,.0f} чел-дн: {GF+GL:,.0f}")
print(f"Доставка вахты: {GTK:,.0f}")

GD = gt + GM + GP + GTX + GF + GL + GTK + D("32000000")
print(f"\nПРЯМЫЕ (с мобилизацией 32 млн): {GD:,.0f}")
GNR = GD * D("0.15")
GCOST = GD + GNR
GMAR = GCOST * D("0.30")
GNB = GCOST + GMAR
print(f"Накладные 15 %: {GNR:,.0f}")
print(f"СЕБЕСТОИМОСТЬ: {GCOST:,.0f}  ({GCOST/D('4778'):,.0f} ₽/м)")
print(f"Маржа 30 %: {GMAR:,.0f}")
print(f"{'ЦЕНА ПОД КЛЮЧ С МАРЖОЙ 30 %':<34}{GNB:>18,.0f}  ({GNB/D('4778'):,.0f} ₽/м)")
print(f"{'ИГОРЬ ПЛАТИТ':<34}{D('470000000'):>18,.0f}  ({D('470000000')/D('4778'):,.0f} ₽/м)")
print(f"{'РАЗНИЦА':<34}{D('470000000')-GNB:>18,.0f}  (×{D('470000000')/GNB:.2f})")

# ================================================================ СВОД
print("\n" + "=" * 114)
print("СВОДКА: ЧТО ДОЛЖНО СТОИТЬ ПОД КЛЮЧ С МАРЖОЙ 30 %")
print("=" * 114)
print(f"{'':<30}{'Себес':>16}{'+30 %':>16}{'Игорь':>16}{'Завыш.'>0 if 0 else 'Завыш.':>10}".replace("{'Завыш.'>0 if 0 else 'Завыш.':>10}", "Завыш."))
print("-" * 90)
for nm, cost, price, igor in [("ГНБ", GCOST, GNB, D("470000000")),
                              ("Зимник", COST, ZIM, D("420000000"))]:
    print(f"{nm:<30}{cost/M:>16,.1f}{price/M:>16,.1f}{igor/M:>16,.1f}{igor/price:>9.2f}×")
print("-" * 90)
print(f"{'ИТОГО':<30}{(GCOST+COST)/M:>16,.1f}{(GNB+ZIM)/M:>16,.1f}{(D('890000000'))/M:>16,.1f}"
      f"{D('890000000')/(GNB+ZIM):>9.2f}×")
print(f"\nПереплата: {D('890000000')-GNB-ZIM:,.0f} ₽ "
      f"({(D('890000000')-GNB-ZIM)/M:,.1f} млн)")

# ================================================================ БАЛАНС
print("\n" + "=" * 114)
print("КАК МЕНЯЕТСЯ СДЕЛКА")
print("=" * 114)
PRICE_NO = D("1630000000") / D("1.22")
Q2P = Q2(PRICE_NO)
TRANSHEYA = D("62090143")            # траншея по схеме Игоря
OURS = D("302737094")                # городок + кабель + ПНР + общие
our_total = OURS + TRANSHEYA

def pack(d):
    z = Q2(d * D("0.06")); np_ = Q2((d + z) * D("0.02")); return d + z + np_

for nm, sub in [("По цифрам Игоря (890)", D("890000000")),
                ("По расчёту под ключ + 30 %", GNB + ZIM),
                ("По нашей смете (370,8)", D("370750900"))]:
    avail = Q2P - sub
    res = avail - our_total
    print(f"{nm:<36}{avail/M:>14,.1f}{our_total/M:>14,.1f}{res/M:>+16,.1f}")

print(f"\nДля справки: траншея по схеме Игоря {TRANSHEYA/M:,.1f} млн, "
      f"наша часть (городок+кабель+ПНР+общие) {OURS/M:,.1f} млн")

json.dump(dict(
    zim=dict(rent=str(rent), fuel=str(fuel), mat=str(MAT), pay=str(PAY), tax=str(TAX),
             food=str(FOOD_S), live=str(LIVE_S), tickets=str(TICKETS), soder=str(SODER),
             mob=str(MOB), direct=str(DIRECT), nr=str(NR), cost=str(COST),
             mar=str(MAR), price=str(ZIM), per_km=str(ZIM / D("120")),
             man_days=str(MANDAYS), igor=str(D("420000000"))),
    gnb=dict(tech=str(gt), mat=str(GM), pay=str(GP), tax=str(GTX),
             food=str(GF), live=str(GL), tickets=str(GTK),
             direct=str(GD), nr=str(GNR), cost=str(GCOST), mar=str(GMAR),
             price=str(GNB), per_m=str(GNB / D("4778")), igor=str(D("470000000"))),
    total=dict(cost=str(GCOST + COST), price=str(GNB + ZIM),
               igor=str(D("890000000")), over=str(D("890000000") - GNB - ZIM)),
    deal=dict(price_no=str(Q2P), transheya=str(TRANSHEYA), ours=str(OURS),
              our_total=str(our_total)),
    blocks=[[a, str(b), str(c)] for a, b, c in B],
), open(os.path.join(HERE, "_podkluch.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print(f"\nwrote _podkluch.json")
