# -*- coding: utf-8 -*-
"""
Себестоимость выполнения работ (затраты подрядчика) — отдельно от сметной стоимости по ФЕР.
Считаем то, что реально уходит со счёта: ФОТ с налогами, техника, ГСМ, проживание,
логистика, материалы. Источники — ПОС (ГСМ, машины, люди) и рыночные ставки 2027.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP

sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)

HERE = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(HERE, "_lsr_data.json"), encoding="utf-8") as f:
    d = json.load(f)
n = lambda v: D(str(v))

# ---------------- исходные из ПОС
CHEL = 97                     # средняя численность, ТЭП прил. А
MES = 10                      # месяцев (этап 8.1.1)
DAYS = MES * 30
CHEL_H = n(d["sums"]["chel_h"])
GSM_T = D("2192.63")          # ПОС п. 5.1: дизель 2138,01 + смазочные 54,62 т
GSM_PRICE = D("92000")        # руб/т с доставкой в ЯНАО (2027)
L_KM = n(d["vols"]["l_km"])
V_TR = n(d["vols"]["v_tr"])
V_SAND = n(d["vols"]["v_sand"])
GNB = n(d["vols"]["gnb"])
ZIM_KM = n(d["vols"]["zim_km"])

# ---------------- 1. ФОТ
# Ставки — рыночные для вахты в ЯНАО 2027, «на руки» за день вахты.
# Ориентир: монтажник ВОЛС на Ямале 220–260 тыс. ₽/мес грязными, вахта 30/30.
# Ставка на руки ≈ 7 500–9 500 ₽/день для рабочих, ИТР дороже.
# Работа в зимний сезон (январь–май), надбавки за Крайний Север в ставке учтены.
RATES = [
    ("Рабочие: монтажники ВОЛС, разнорабочие, водители", 62, D("7500"), "рынок вахты ЯНАО 2027, ~225 тыс. ₽/мес грязными"),
    ("Машинисты: экскаватор, бульдозер, каток, ГНБ", 18, D("9500"), "уровень машиниста тяжёлой техники на Ямале"),
    ("Сварщики ВОЛС / наладчики", 6, D("12000"), "дефицитная специальность, 360 тыс. ₽/мес грязными"),
    ("ИТР: РП, ПТО, геодезист, механик, мастер", 11, D("11000"), "ИТР вахта ЯНАО"),
]
# Точный налоговый множитель: на руки → грязная (НДФЛ 13 %) → +взносы 30,2 %
TAX_K = Q2(D("1") / D("0.87") * D("1.302"))     # ≈ 1,4966
fot_rows = []
FOT_SM = D("0")
for name, cnt, rate, why in RATES:
    per_day = D(cnt) * rate
    total = per_day * D(DAYS)
    FOT_SM += total
    fot_rows.append(dict(name=name, cnt=cnt, rate=rate, day=Q2(per_day),
                         total=Q2(total), why=why))
FOT_SM = Q2(FOT_SM)
FOT_FULL = Q2(FOT_SM * TAX_K)
TAX_FOT = FOT_FULL - FOT_SM

# ---------------- 2. ГСМ
GSM_SUM = Q2(GSM_T * GSM_PRICE)

# ---------------- 3. Техника
# Своя — амортизация; арендованная — ставка × месяцы.
PARK = [
    ("Бульдозер CAT D6T с грунторезом", 2, "своя", D("20000000"), D("0.45")),
    ("Погрузчик BIZON 932", 1, "своя", D("6500000"), D("0.50")),
    ("Болотоход ТРЭКОЛ", 1, "своя", D("11000000"), D("0.55")),
    ("Установка ГНБ GOODENG GS1500", 2, "подрядчик", D("38000000"), D("0.50")),
    ("Экскаватор-погрузчик JCB", 1, "своя", D("9500000"), D("0.45")),
    ("КАМАЗ КМУ 9 т + прицеп 12 м", 1, "своя", D("12500000"), D("0.50")),
    ("Вагон-бытовки, ангары, ДГУ, связь", 1, "своя", D("22000000"), D("0.35")),
]
# амортизация своей техники на проект: стоимость / (5 лет × 250 раб.дней) × дни проекта
DAYS_PROJ = D(MES * 30)
AMORT = D("0")
OWN_VAL = D("0")
for name, cnt, kind, price, resid in PARK:
    if kind == "своя":
        v = D(cnt) * price
        OWN_VAL += v
        AMORT += v * DAYS_PROJ / (D("5") * D("250"))
# аренда ГНБ у подрядчика: рынок 2,2 млн/мес за установку
GNB_RENT = D("2") * D("2200000") * D(MES)
TECH = Q2(AMORT + GNB_RENT)

# ---------------- 4. Проживание и питание
LIVE_RATE = D("2300")      # проживание в ВЗиС
FOOD_RATE = D("1500")      # питание
LIVE = Q2(D(CHEL) * D(DAYS) * LIVE_RATE)
FOOD = Q2(D(CHEL) * D(DAYS) * FOOD_RATE)

# ---------------- 5. Логистика
DELIVERY_PEOPLE = Q2(D("32000000"))     # вахта: авиа/ж-д/автобус, 2 сезона
PEREB_MACH = Q2(D("46000000"))          # перебазировка 60 ед. Тюмень – Карская – трасса

# ---------------- 6. Материалы
CABLE_KM = Q2(L_KM * D("1.03"))
CABLE = Q2(CABLE_KM * D("430000"))
SAND = Q2(V_SAND * D("2600"))
PIPE = Q2(GNB * D("2") * D("780"))
TAPE_M = Q2(n(d["vols"]["l_m"]) * D("1.05"))
TAPE = Q2(TAPE_M / D("100") * D("1850"))
BENT = Q2(n(d["vols"]["gnb_bent"]) * D("24500"))
OTKHOD = Q2(n(d["vols"]["v_otkhod"]) * D("16010.26"))
MAT = CABLE + SAND + PIPE + TAPE + BENT + OTKHOD

# ---------------- 7. Прочие (ВЗиС, ПНР, охрана, стройконтроль, переправы, съезды)
VZIS = D("42000000")
PNR = D("18000000")
OHRANA = D("25000000")
STROYKONTR = D("12000000")
LP = D("12600000")
SEZD = D("8000000")
PROCH = VZIS + PNR + OHRANA + STROYKONTR + LP + SEZD

# ---------------- 8. Накладные расходы компании (АУП, офис, ИТ)
OVERHEAD_PCT = D("0.10")
DIRECT = FOT_FULL + GSM_SUM + TECH + LIVE + FOOD + DELIVERY_PEOPLE + PEREB_MACH + MAT + PROCH
OVERHEAD = Q2(DIRECT * OVERHEAD_PCT)
NEPR = Q2((DIRECT + OVERHEAD) * D("0.05"))
COST = DIRECT + OVERHEAD + NEPR

# ---------------- сравнение со сметой
SMR_T = n(d["sums"]["smr_t"])
TOTAL_SMETA = n(d["sums"]["total"])
KP_NO = n(d["sums"]["kp_no"])
KP_DISC = n(d["sums"]["kp_disc"])

print("=" * 92)
print("СЕБЕСТОИМОСТЬ ВЫПОЛНЕНИЯ РАБОТ (этап 8.1.1)")
print("=" * 92)
print("\n1. ФОТ (вахта, ставки на руки)")
for r in fot_rows:
    print(f"   {r['name'][:44]:<46} {r['cnt']:>3} чел × {r['rate']:>6}/дн = {r['total']:>16,.0f}")
print(f"   {'ИТОГО ФОТ (на руки)':<46} {'':>3}      {'':>6}   {FOT_SM:>16,.0f}")
print(f"   {'Налоги и взносы (×1,4966: НДФЛ 13 % + взносы 30,2 %)':<56} {TAX_FOT:>16,.0f}")
print(f"   {'ФОТ полная стоимость':<56} {FOT_FULL:>16,.0f}")
print(f"\n2. ГСМ: {GSM_T} т × {GSM_PRICE} ₽/т          {GSM_SUM:>19,.0f}")
print(f"3. Техника:")
print(f"   амортизация своей ({OWN_VAL:,.0f} ₽ парк, {MES} мес)   {AMORT:>14,.0f}")
print(f"   аренда 2 установок ГНБ, {MES} мес                      {GNB_RENT:>14,.0f}")
print(f"   итого техника                                        {TECH:>14,.0f}")
print(f"4. Проживание {CHEL}×{DAYS}×{LIVE_RATE}                     {LIVE:>16,.0f}")
print(f"   Питание    {CHEL}×{DAYS}×{FOOD_RATE}                     {FOOD:>16,.0f}")
print(f"5. Доставка людей                                     {DELIVERY_PEOPLE:>16,.0f}")
print(f"   Перебазировка техники                               {PEREB_MACH:>16,.0f}")
print(f"6. Материалы:")
print(f"   кабель {CABLE_KM:,.0f} км × 430 000                     {CABLE:>16,.0f}")
print(f"   песок {V_SAND:,.0f} м3 × 2 600                        {SAND:>16,.0f}")
print(f"   труба ПЭ {GNB*2:,.0f} м × 780                          {PIPE:>16,.0f}")
print(f"   лента сигнальная {TAPE_M:,.0f} м / 100 × 1 850          {TAPE:>16,.0f}")
print(f"   бентонит {d['vols']['gnb_bent']} т × 24 500                    {BENT:>16,.0f}")
print(f"   вывоз отходов {d['vols']['v_otkhod']} м3 × 16 010,26             {OTKHOD:>16,.0f}")
print(f"   итого материалы                                     {MAT:>16,.0f}")
print(f"7. Прочие (ВЗиС, ПНР, охрана, стройконтроль, переправы)  {PROCH:>16,.0f}")
print(f"\n   ПРЯМЫЕ ЗАТРАТЫ                                      {DIRECT:>16,.0f}")
print(f"   Накладные 10 %                                      {OVERHEAD:>16,.0f}")
print(f"   Непредвиденные 5 %                                  {NEPR:>16,.0f}")
print(f"   {'СЕБЕСТОИМОСТЬ':<48} {COST:>16,.0f}")
print()
print(f"   на 1 км линии                                       {Q2(COST / L_KM):>16,.0f}")
print(f"   на 1 м3 траншеи                                     {Q2(COST / V_TR):>16,.0f}")
print("=" * 92)
print("СРАВНЕНИЕ")
print("=" * 92)
print(f"   Сметная стоимость СМР по ФЕР (текущие цены)         {SMR_T:>16,.0f}")
print(f"   Смета полностью (с прайсом, калькуляцией, НДС-базой) {TOTAL_SMETA:>15,.0f}")
print(f"   Себестоимость выполнения                            {COST:>16,.0f}")
print(f"   Сметная прибыль (СМР − себестоимость)               {Q2(SMR_T - COST):>16,.0f}")
print()
print(f"   Цена КП без НДС (их предложение)                    {KP_NO:>16,.0f}")
print(f"   Цена после скидки 100 млн                           {KP_DISC:>16,.0f}")
print(f"   Их прибыль = цена − себестоимость                   {Q2(KP_DISC - COST):>16,.0f}  = {Q2((KP_DISC-COST)/KP_DISC*100)} %")
print(f"   Моя смета по ФЕР − себестоимость                    {Q2(TOTAL_SMETA - COST):>16,.0f}  = {Q2((TOTAL_SMETA-COST)/TOTAL_SMETA*100)} %")
print("=" * 92)

OUT = os.path.join(HERE, "_cost_data.json")
def s(x): return str(x) if isinstance(x, D) else x
with open(OUT, "w", encoding="utf-8") as f:
    json.dump(dict(
        fot_rows=[{k: s(v) for k, v in r.items()} for r in fot_rows],
        fot_sm=s(FOT_SM), tax_fot=s(TAX_FOT), fot_full=s(FOT_FULL),
        gsm_t=s(GSM_T), gsm_price=s(GSM_PRICE), gsm=s(GSM_SUM),
        amort=s(AMORT), own_val=s(OWN_VAL), gnb_rent=s(GNB_RENT), tech=s(TECH),
        live=s(LIVE), food=s(FOOD), live_rate=s(LIVE_RATE), food_rate=s(FOOD_RATE),
        delivery=s(DELIVERY_PEOPLE), pereb=s(PEREB_MACH),
        cable=s(CABLE), cable_km=s(CABLE_KM), sand=s(SAND), pipe=s(PIPE), mat=s(MAT),
        tape=s(TAPE), tape_m=s(TAPE_M), bent=s(BENT), otkhod=s(OTKHOD),
        proch=s(PROCH), vzis=s(VZIS), pnr=s(PNR), ohrana=s(OHRANA),
        stroykontr=s(STROYKONTR), lp=s(LP), sezd=s(SEZD),
        direct=s(DIRECT), overhead=s(OVERHEAD), nepr=s(NEPR), cost=s(COST),
        smr_t=s(SMR_T), total_smeta=s(TOTAL_SMETA), kp_no=s(KP_NO), kp_disc=s(KP_DISC),
        per_km=s(Q2(COST / L_KM)), per_m3=s(Q2(COST / V_TR)),
        chel=CHEL, days=DAYS, mes=MES, days_proj=s(DAYS_PROJ),
        margin_kp=s(Q2(KP_DISC - COST)), margin_kp_pct=s(Q2((KP_DISC-COST)/KP_DISC*100)),
        margin_smeta=s(Q2(TOTAL_SMETA - COST)), margin_smeta_pct=s(Q2((TOTAL_SMETA-COST)/TOTAL_SMETA*100)),
    ), f, ensure_ascii=False, indent=2)
print("wrote", OUT)
