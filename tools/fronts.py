# -*- coding: utf-8 -*-
"""
МОДЕЛЬ: ГНБ + ЗИМНИК + РЕКУЛЬТИВАЦИЯ — субподрядчикам под ключ (890 млн).
Нам остаются: городок (ВЗиС) + прокладка кабеля (траншея, кабель, муфты, ПНР).
Вопрос: хватает ли остатка от 1 336 млн без НДС.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
HERE = os.path.dirname(os.path.abspath(__file__))
D_ = json.load(open(os.path.join(HERE, "_lsr2.json"), encoding="utf-8"))
M = D("1000000")
n = lambda v: D(str(v))

IDX_OT = n(D_["idx"]["ot"]); IDX_EM = n(D_["idx"]["em"]); IDX_MAT = n(D_["idx"]["mat"])

def work_t(w):
    ozp = n(w["ozp"]); em = n(w["em"]); zpm = n(w["zpm"]); mat = n(w["mat"])
    ozp_t = ozp * IDX_OT
    em_t = (em - zpm) * IDX_EM + zpm * IDX_OT
    mat_t = mat * IDX_MAT
    nr_t = n(w["nr_sum"]) * IDX_OT
    sp_t = n(w["sp_sum"]) * IDX_OT
    return ozp_t + em_t + mat_t + nr_t + sp_t

SEC_NAME = {
    "1": "Рекультивация (техн. + биол.)",
    "2": "Земляные работы (траншея)",
    "3": "Прокладка ВОК (кабель, муфты, КИП)",
    "4": "ГНБ (переходы)",
    "5": "Зимняя автодорога",
    "6": "ВЗиС — городок (блок-контейнеры)",
    "7": "ПНР — измерения ВОЛС",
}
sec = {}
for w in D_["work"]:
    sec.setdefault(w["section"], []).append(w)

print("=" * 112)
print("СМР ПО РАЗДЕЛАМ В ТЕКУЩИХ ЦЕНАХ (индексы Минстроя, ЯНАО, I кв. 2026)")
print("=" * 112)
SEC_T = {}
print(f"{'Разд':<6}{'Название':<44}{'Поз':>5}{'Сумма, ₽':>22}")
print("-" * 78)
for s in sorted(sec):
    t = sum((work_t(w) for w in sec[s]), D("0"))
    SEC_T[s] = Q2(t)
    print(f"{s:<6}{SEC_NAME[s]:<44}{len(sec[s]):>5}{t:>22,.2f}")
print("-" * 78)
SMR_CHECK = sum(SEC_T.values(), D("0"))
SM = n(D_["sums"]["smr_t"])
print(f"{'':6}{'ИТОГО СМР':<44}{'':>5}{SMR_CHECK:>22,.2f}")
print(f"{'':6}{'в смете':<44}{'':>5}{SM:>22,.2f}  {'' if abs(SMR_CHECK-SM) < 1 else 'РАСХОЖДЕНИЕ'}")

# ---------------------------------------------------------------- материалы
print("\n" + "=" * 112)
print("МАТЕРИАЛЫ ПО ПРАЙСУ")
print("=" * 112)
PI = D_["price_items"]
def pi(kw):
    for p in PI:
        if kw.lower() in p["name"].lower():
            return Q2(n(p["qty"]) * n(p["price"]))
    raise KeyError(kw)
CABLE = pi("Кабель оптический"); SAND = pi("Песок карьерный")
TRUBA = pi("Труба ПЭ"); TAPE = pi("Лента сигнальная")
BENT = pi("Бентонит"); KOT = pi("Камера оптическая"); OTT = pi("Вывоз излишков")
for nm, v in [("Кабель 160,182 км", CABLE), ("Песок 34 800 м³", SAND),
              ("Труба ПЭ 9 556 м", TRUBA), ("Лента сигнальная", TAPE),
              ("Бентонит 118,2 т", BENT), ("КОТ 32 шт", KOT),
              ("Вывоз грунта и шлама 4 500 м³", OTT)]:
    print(f"  {nm:<40}{v:>18,.2f}")
PI_SUM = CABLE + SAND + TRUBA + TAPE + BENT + KOT + OTT
print(f"  {'ИТОГО':<40}{PI_SUM:>18,.2f}")
print(f"  {'в смете':<40}{n(D_['sums']['price']):>18,.2f}")

SHLAM = D("3939"); OTT_M3 = D("4500")
OTT_GNB = Q2(OTT * SHLAM / OTT_M3)
OTT_OUR = OTT - OTT_GNB

# ---------------------------------------------------------------- перевозка
print("\n" + "=" * 112)
print("ПЕРЕВОЗКА (ФССЦпг-2020)")
print("=" * 112)
pv_total = n(D_["sums"]["perevoz"])
pv_map = {}
for x in D_["perevoz"]:
    nm = x["name"]; base = n(x["base"])
    if "песка" in nm:    pv_map["песок"] = base
    elif "грунта" in nm: pv_map["шлам"] = base
    elif "кабеля" in nm: pv_map["кабель"] = base
    elif "трубы" in nm:  pv_map["труба"] = base
tot_base = sum(pv_map.values(), D("0"))
PV_T = {k: Q2(v / tot_base * pv_total) for k, v in pv_map.items()}
for k, v in PV_T.items():
    print(f"  {k:<20}{v:>18,.2f}")
print(f"  {'ИТОГО':<20}{sum(PV_T.values(), D('0')):>18,.2f}  (в смете {pv_total:,.2f})")

# ---------------------------------------------------------------- прочие
print("\n" + "=" * 112)
print("ПРОЧИЕ ЗАТРАТЫ")
print("=" * 112)
OT = {o["name"]: n(o["total"]) for o in D_["other"]}
for k, v in OT.items():
    print(f"  {k[:70]:<72}{v:>16,.0f}")
print(f"  {'ИТОГО':<72}{sum(OT.values(), D('0')):>16,.0f}")
PNR = n(D_["sums"]["pnr"])
print(f"\nПНР комплексное опробование: {PNR:,.0f}")

def g(kw):
    for k, v in OT.items():
        if kw.lower() in k.lower():
            return v
    raise KeyError(kw)

# ================================================================ РАСКЛАДКА
print("\n" + "=" * 112)
print("РАСКЛАДКА: ЧЕЙ ФРОНТ")
print("=" * 112)

G_GNB = SEC_T["4"] + TRUBA + BENT + KOT + OTT_GNB + PV_T["труба"]
G_WINTER = SEC_T["5"] + g("Ледовые переправы") + g("Съезды к ледовым")
G_RECULT = SEC_T["1"]

O_EARTH = SEC_T["2"] + SAND + PV_T["песок"]
O_CABLE = SEC_T["3"] + CABLE + TAPE + OTT_OUR + PV_T["кабель"]
O_CAMP = SEC_T["6"] + g("Обустройство ВЗиС")
O_PNR = SEC_T["7"] + PNR

OUR_PEOPLE = D("50"); PR_CNT = D("97")
LIVE = Q2(g("Вахтовые поселки") / PR_CNT * OUR_PEOPLE)
FOOD = Q2(g("Питание") / PR_CNT * OUR_PEOPLE)
O_CAMP += LIVE + FOOD
O_SHARED = (g("Доставка персонала") + g("Связь") + g("Охрана") +
            g("Стройконтроль") + g("негативное воздействие") + g("Получение разрешений"))
O_MOB = g("Перебазировка техники")

print("\nСУБПОДРЯДЧИКАМ (по нашей смете):")
print(f"  {'ГНБ (СМР + труба + бентонит + КОТ + шлам)':<46}{G_GNB:>20,.0f}")
print(f"  {'Зимник (полотно + переправы + съезды)':<46}{G_WINTER:>20,.0f}")
print(f"  {'Рекультивация':<46}{G_RECULT:>20,.0f}")
SUB_EST = G_GNB + G_WINTER + G_RECULT
print(f"  {'ВСЕГО ПО СМЕТЕ':<46}{SUB_EST:>20,.0f}")
print(f"  {'Игорь платит субподрядчикам':<46}{D('890000000'):>20,.0f}")
print(f"  {'Разница (переплата)':<46}{D('890000000')-SUB_EST:>20,.0f}")

print("\nНАМ ОСТАЁТСЯ:")
print(f"  {'Траншея (рыхление, проходка, песок, засыпка)':<46}{O_EARTH:>20,.0f}")
print(f"  {'Кабель, муфты, КИП, лента, вводы':<46}{O_CABLE:>20,.0f}")
print(f"  {'Городок ВЗиС + проживание/питание 50 чел':<46}{O_CAMP:>20,.0f}")
print(f"  {'ПНР (измерения + опробование)':<46}{O_PNR:>20,.0f}")
print(f"  {'Общие: доставка, связь, охрана, ИД':<46}{O_SHARED:>20,.0f}")
print(f"  {'Перебазировка техники':<46}{O_MOB:>20,.0f}")
OUR_DIRECT = O_EARTH + O_CABLE + O_CAMP + O_PNR + O_SHARED + O_MOB
print(f"  {'ПРЯМЫЕ':<46}{OUR_DIRECT:>20,.0f}")

ZIM_PCT = n(D_["sums"]["zim_pct"]) / D("100")
NEPR_PCT = n(D_["sums"]["nepr_pct"]) / D("100")
ZIM_OUR = Q2(OUR_DIRECT * ZIM_PCT)
NEPR_OUR = Q2((OUR_DIRECT + ZIM_OUR) * NEPR_PCT)
OUR_TOTAL = OUR_DIRECT + ZIM_OUR + NEPR_OUR
print(f"  {'Зимнее удорожание 6 %':<46}{ZIM_OUR:>20,.0f}")
print(f"  {'Непредвиденные 2 %':<46}{NEPR_OUR:>20,.0f}")
print(f"  {'НАША ЧАСТЬ ВСЕГО':<46}{OUR_TOTAL:>20,.0f}")

# ================================================================ ФИНАНСЫ
PRICE_VAT = D("1630000000")
PRICE_NO = Q2(PRICE_VAT / D("1.22"))
AVAIL = PRICE_NO - D("890000000")

print("\n" + "=" * 112)
print("ФИНАНСОВЫЙ РЕЗУЛЬТАТ")
print("=" * 112)
print(f"Цена с НДС (согласовано)          {PRICE_VAT:>20,.0f}")
print(f"Цена без НДС (÷1,22)              {PRICE_NO:>20,.0f}")
print(f"Минус субподрядчики                {D('-890000000'):>20,.0f}")
print(f"ОСТАТОК НА НАШИ РАБОТЫ             {AVAIL:>20,.0f}")
print(f"Наша часть по смете                {OUR_TOTAL:>20,.0f}")
res = AVAIL - OUR_TOTAL
print(f"{'РЕЗУЛЬТАТ':<34}{res:>20,.0f}")
print(f"{'в процентах к остатку':<34}{res/AVAIL*100:>19,.1f} %")
print(f"\nДоля субподряда в цене без НДС: {D('890000000')/PRICE_NO*100:>5.1f} %")
print(f"Доля наших работ в цене без НДС: {OUR_TOTAL/PRICE_NO*100:>5.1f} %")
print(f"Сумма: {(OUR_TOTAL+D('890000000'))/PRICE_NO*100:>5.1f} % от цены")

print("\n" + "=" * 112)
print("СЦЕНАРИИ")
print("=" * 112)
cases = [
    ("1. База: 1,63 с НДС, субы 890", PRICE_NO, D("890000000"), D("1")),
    ("2. Субы по нашей смете (реально)", PRICE_NO, SUB_EST, D("1")),
    ("3. Асгард забирает 100 млн", PRICE_NO - D("100000000"), D("890000000"), D("1")),
    ("4. Асгард 100 + субы по смете", PRICE_NO - D("100000000"), SUB_EST, D("1")),
    ("5. База, но наши затраты +15 %", PRICE_NO, D("890000000"), D("1.15")),
    ("6. Асгард 100 + наши +15 %", PRICE_NO - D("100000000"), D("890000000"), D("1.15")),
]
print(f"{'Сценарий':<40}{'Остаток':>14}{'Надо':>14}{'Итог':>16}{'%':>8}")
print("-" * 94)
rows_out = []
for nm, price, sub, k in cases:
    av = price - sub
    need = Q2(OUR_TOTAL * k)
    r = av - need
    rows_out.append([nm, str(av), str(need), str(r)])
    print(f"{nm:<40}{av/M:>13,.1f}{need/M:>14,.1f}{r/M:>16,.1f}{r/av*100:>7.1f}%")

json.dump(dict(
    sec={k: str(v) for k, v in SEC_T.items()},
    sub=dict(gnb=str(G_GNB), winter=str(G_WINTER), recult=str(G_RECULT), total=str(SUB_EST)),
    ours=dict(earth=str(O_EARTH), cable=str(O_CABLE), camp=str(O_CAMP), pnr=str(O_PNR),
              shared=str(O_SHARED), mob=str(O_MOB), direct=str(OUR_DIRECT),
              zim=str(ZIM_OUR), nepr=str(NEPR_OUR), total=str(OUR_TOTAL)),
    price_vat=str(PRICE_VAT), price_no=str(PRICE_NO), avail=str(AVAIL), result=str(res),
    mat=dict(cable=str(CABLE), sand=str(SAND), truba=str(TRUBA), tape=str(TAPE),
             bent=str(BENT), kot=str(KOT), otthod=str(OTT), ott_gnb=str(OTT_GNB),
             ott_our=str(OTT_OUR)),
    pv={k: str(v) for k, v in PV_T.items()},
    other={k: str(v) for k, v in OT.items()},
    live=str(LIVE), food=str(FOOD), people=str(OUR_PEOPLE), pnr=str(PNR),
    cases=rows_out,
), open(os.path.join(HERE, "_fronts.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print(f"\nwrote {os.path.join(HERE, '_fronts.json')}")
