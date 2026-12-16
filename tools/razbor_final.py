# -*- coding: utf-8 -*-
"""
Главная проверка: сходится ли 1,1 млрд Игоря с моей сметой 1,17 млрд по сумме,
но расходится по структуре? И что нужно на "остальное" — техника.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)

HERE = os.path.dirname(os.path.abspath(__file__))
L = json.load(open(os.path.join(HERE, "_lsr2.json"), encoding="utf-8"))
n = lambda v: D(str(v))
S, V, IDX = L["sums"], L["vols"], L["idx"]
OT, EM, MAT = n(IDX["ot"]), n(IDX["em"]), n(IDX["mat"])

def sec(sec):
    items = [w for w in L["work"] if w["section"] == sec]
    g = lambda k: sum((n(w[k]) for w in items), D("0"))
    ozp, em, zpm, mat = g("ozp"), g("em"), g("zpm"), g("mat")
    pz = Q2(ozp*OT) + Q2((em-zpm)*EM + zpm*OT) + Q2(mat*MAT)
    return Q2(pz + Q2(g("nr_sum")*OT) + Q2(g("sp_sum")*OT))

# ---------------- ГНБ: полный состав по ПОС п. 8.5.5
GNB_M, GNB_N = n(V["gnb"]), V["gnb_n"]
gnb_smr = sec("4")
gnb_truba = D("780") * GNB_M * 2
gnb_bent = n(V["bent"]) * D("24500")
gnb_kot = D(V["kot"]) * D("42000")
# монтаж/демонтаж установки (я НЕ учёл)
mont = Q2(D("1424.43") * D("21.52") * GNB_N)
demont = Q2(D("582.43") * D("21.52") * GNB_N)
# временные площадки 20×10 м × 16 = 3200 м2, планировка + отсыпка
ploshadki = Q2(D("3200") / D("1000") * D("81.36") * D("21.52"))
gnb_all = gnb_smr + gnb_truba + gnb_bent + gnb_kot + mont + demont + ploshadki

# ---------------- Зимник
zim_smr = sec("5")
zim_lp = D("13500000")
zim_soder = D("16500000")   # содержание сезона (рыночная)
zim_sezdi = D("3400000")
zim_all = zim_smr + zim_lp + zim_soder + zim_sezdi

# ---------------- Остальное
PRICE = n(S["price"]); PEREV = n(S["perevoz"]); OTHER = n(S["other"]); PNR = n(S["pnr"])
ZIM_UDOR = n(S["zim"]); NEPR = n(S["nepr"])
# "остальное" = всё минус ГНБ-составляющие минус зимник-составляющие
COST = n(S["total"])
OTHER_ALL = COST - gnb_all - zim_all

print("=" * 104)
print("ГЛАВНАЯ ГИПОТЕЗА: сумма сходится, структура — нет")
print("=" * 104)
IGOR_GNB, IGOR_ZIM, IGOR_TOTAL = D("470000000"), D("420000000"), D("1100000000")
IGOR_OTHER = IGOR_TOTAL - IGOR_GNB - IGOR_ZIM

print(f"\n{'Статья':<40}{'Моя смета':>18}{'Игорь':>18}{'Разница':>18}")
print("-" * 94)
rows = [
    ("ГНБ (4 778 м, 16 переходов)", gnb_all, IGOR_GNB),
    ("Зимник 120 км + переправы", zim_all, IGOR_ZIM),
    ("ВСЁ ОСТАЛЬНОЕ", OTHER_ALL, IGOR_OTHER),
]
for name, mine, his in rows:
    print(f"{name:<40}{mine:>18,.0f}{his:>18,.0f}{his-mine:>18,.0f}")
print("-" * 94)
print(f"{'ИТОГО СЕБЕСТОИМОСТЬ':<40}{COST:>18,.0f}{IGOR_TOTAL:>18,.0f}{IGOR_TOTAL-COST:>18,.0f}")

print(f"\nСумма: моя {COST:,.0f} vs Игорь {IGOR_TOTAL:,.0f} — разница {IGOR_TOTAL-COST:,.0f} "
      f"({(IGOR_TOTAL-COST)/COST*100:.1f}%)")
print("НО:")
print(f"  ГНБ: Игорь завысил на {IGOR_GNB-gnb_all:,.0f} ({IGOR_GNB/gnb_all:.1f}×)")
print(f"  Зимник: Игорь завысил на {IGOR_ZIM-zim_all:,.0f} ({IGOR_ZIM/zim_all:.1f}×)")
print(f"  Остальное: Игорь ЗАНИЗИЛ на {OTHER_ALL-IGOR_OTHER:,.0f} "
      f"(у него в {OTHER_ALL/IGOR_OTHER:.1f} раза меньше)")

print("\n" + "=" * 104)
print("НОВАЯ ЦЕНА 1,63 МЛРД: кто сколько заработает")
print("=" * 104)
NEW_VAT = D("1630000000"); NEW_NO = Q2(NEW_VAT / D("1.22"))
print(f"  Цена с НДС 22 %:                 {NEW_VAT:>16,.0f}")
print(f"  без НДС:                         {NEW_NO:>16,.0f}")
print()
print(f"{'Сценарий':<44}{'Себестоимость':>18}{'Прибыль':>16}{'Маржа':>9}")
print("-" * 87)
for name, c in (("По моей смете", COST), ("По расчёту Игоря", IGOR_TOTAL)):
    m = NEW_NO - c
    print(f"{name:<44}{c:>18,.0f}{m:>16,.0f}{m/NEW_NO*100:>8.1f}%")
print()
print("  Если Бикар отдаёт нам 100 млн скидки:")
for name, c in (("  по моей смете", COST), ("  по расчёту Игоря", IGOR_TOTAL)):
    base = NEW_NO - D("100000000")
    m = base - c
    print(f"{name:<44}{base:>18,.0f}{m:>16,.0f}{m/base*100:>8.1f}%")

print("\n" + "=" * 104)
print("ЧТО НУЖНО ИГОРЮ НА 'ОСТАЛЬНОЕ' — техника")
print("=" * 104)
# на остальное (траншея 145 км, кабель, рекультивация) нужна техника
TECH = [
    ("Экскаватор гусеничный 0,65 м3", 6, D("8500000"), "траншея 145 км", "аренда/лизинг"),
    ("Экскаватор роторный (траншеекопатель)", 1, D("25000000"), "основная проходка траншеи", "лизинг"),
    ("Бульдозер 96 кВт", 2, D("12000000"), "засыпка, планировка", "своя"),
    ("Каток прицепной 25 т", 2, D("4200000"), "уплотнение засыпки", "своя"),
    ("Автосамосвал 20 т", 13, D("12500000"), "возка песка 55 680 т", "лизинг"),
    ("Автосамосвал 10 т", 1, D("7500000"), "подвоз на трассу", "лизинг"),
    ("Погрузчик фронтальный", 2, D("6500000"), "погрузка песка", "своя"),
    ("Автогрейдер", 1, D("12500000"), "планировка полосы", "аренда"),
    ("Автокран 16 т", 1, D("12500000"), "разгрузка кабеля", "аренда"),
    ("КАМАЗ КМУ с прицепом", 1, D("12500000"), "перевозка барабанов", "своя"),
    ("Автоцистерна воды 10 м3", 4, D("5200000"), "вода для раствора и быта", "лизинг"),
    ("Топливозаправщик 10 м3", 3, D("5400000"), "2 192 т дизеля", "лизинг"),
    ("Автовахта 32 чел", 4, D("8500000"), "возка 97 чел", "лизинг"),
    ("Вакуумная машина 10 м3", 2, D("6500000"), "вывоз стоков", "аренда"),
    ("Электростанция 100 кВт", 2, D("2600000"), "питание лагеря", "своя"),
    ("Электростанция 60 кВт", 2, D("1700000"), "питание инструмента", "своя"),
    ("Лаборатория ЛИОК", 2, D("6000000"), "сварка волокон", "своя"),
    ("Машина монтажная ГАЗ-66", 1, D("2500000"), "прокладка кабеля", "своя"),
    ("Трубоукладчик 6,3 т", 1, D("4500000"), "поддержка кабеля", "аренда"),
    ("Бентонито-смесительный комплекс", 2, D("7000000"), "раствор для ГНБ", "своя"),
]
tot_val = sum((D(c) * p for _, c, p, _, _ in TECH), D("0"))
by_kind = {}
for _, c, p, _, k in TECH:
    by_kind.setdefault(k, D("0"))
    by_kind[k] += D(c) * p
print(f"  Всего {len(TECH)} позиций на {tot_val:,.0f} руб (стоимость парка)")
for k, v in by_kind.items():
    print(f"    {k:<20} {v:>14,.0f}")

print("\n" + "=" * 104)
print("ПРОВЕРКА: можно ли уложиться в 1,63 млрд")
print("=" * 104)
print(f"  Цена без НДС:            {NEW_NO:>16,.0f}")
print(f"  Себестоимость (моя):     {COST:>16,.0f}")
print(f"  Остаток:                 {NEW_NO-COST:>16,.0f}  ({(NEW_NO-COST)/NEW_NO*100:.1f}%)")
print(f"\n  Резерв на риски (те 116 млн из прошлого анализа):")
RISK = D("116765357")
print(f"  Прибыль после рисков:    {NEW_NO-COST-RISK:>16,.0f}  ({(NEW_NO-COST-RISK)/NEW_NO*100:.1f}%)")
print(f"\n  ВЫВОД: {'уложиться можно, но запас тонкий' if NEW_NO-COST-RISK > 0 else 'НЕ укладывается'}")

out = os.path.join(HERE, "_razbor2.json")
def s(x): return str(x) if isinstance(x, D) else x
with open(out, "w", encoding="utf-8") as f:
    json.dump(dict(
        new_vat=s(NEW_VAT), new_no=s(NEW_NO),
        cost=s(COST), igor=s(IGOR_TOTAL),
        gnb_mine=s(gnb_all), gnb_igor=s(IGOR_GNB), gnb_diff=s(IGOR_GNB-gnb_all),
        zim_mine=s(zim_all), zim_igor=s(IGOR_ZIM), zim_diff=s(IGOR_ZIM-zim_all),
        other_mine=s(OTHER_ALL), other_igor=s(IGOR_OTHER),
        other_diff=s(OTHER_ALL-IGOR_OTHER),
        margin_mine=s(NEW_NO-COST), margin_mine_pct=s((NEW_NO-COST)/NEW_NO*100),
        margin_igor=s(NEW_NO-IGOR_TOTAL), margin_igor_pct=s((NEW_NO-IGOR_TOTAL)/NEW_NO*100),
        tech=[[a, b, s(c), d, e] for a, b, c, d, e in TECH], tech_val=s(tot_val),
        by_kind={k: s(v) for k, v in by_kind.items()},
        risk=s(RISK),
        gnb_parts=dict(smr=s(gnb_smr), truba=s(gnb_truba), bent=s(gnb_bent),
                       kot=s(gnb_kot), mont=s(mont), demont=s(demont), ploshadki=s(ploshadki)),
        zim_parts=dict(smr=s(zim_smr), lp=s(zim_lp), soder=s(zim_soder), sezdi=s(zim_sezdi)),
        price=s(PRICE), perevoz=s(PEREV), other=s(OTHER), pnr=s(PNR),
        zim_udor=s(ZIM_UDOR), nepr=s(NEPR),
        l_trassa=s(n(V["l_trassa"])), gnb_m=s(GNB_M), gnb_n=GNB_N,
        zim_km=s(n(V["zim_km"])), cable=s(n(next(x["total"] for x in L["price_items"] if "Кабель" in x["name"]))),
    ), f, ensure_ascii=False, indent=2)
print(f"\nwrote {out}")
