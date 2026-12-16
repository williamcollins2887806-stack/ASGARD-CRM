# -*- coding: utf-8 -*-
"""
ФИНАЛЬНАЯ модель себестоимости. Исправлены две ошибки предыдущих версий:

1) ПАРК ТЕХНИКИ: было 7 позиций, по табл. 5.1 ПОС на этап 8.1.1 нужно ~40.
2) ЧИСЛЕННОСТЬ: считал 117 чел, а по трудоёмкости ПОС выходит 95 — что сходится
   с ТЭП ПОС (97 чел средняя численность). Значит, численность была завышена,
   а техника — занижена.

Плюс убран двойной счёт: возка песка сидит в стоимости техники (21 самосвал),
поэтому песок берём только по цене карьера.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP

sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
Q0 = lambda x: D(x).quantize(D("1"), rounding=ROUND_HALF_UP)

HERE = os.path.dirname(os.path.abspath(__file__))
L = json.load(open(os.path.join(HERE, "_lsr_data.json"), encoding="utf-8"))
n = lambda v: D(str(v))

MES, DAYS = 10, 300
H_PER = D("2400")          # 300 дней × 8 ч = 2400 ч на человека за вахту
L_KM = n(L["vols"]["l_km"])
V_SAND = n(L["vols"]["v_sand"])
GNB = n(L["vols"]["gnb"])

# ============================================================ 1. ЧИСЛЕННОСТЬ (по трудоёмкости ПОС табл. 7.1)
W_H, M_H = D("70583"), D("118248")
W_N = int(-(-W_H // H_PER))     # ceil = 30
M_N = int(-(-M_H // H_PER))     # ceil = 50
SVAR_N, ITR_N = 6, 9
PEOPLE = W_N + M_N + SVAR_N + ITR_N
print(f"Численность по ПОС: рабочие {W_H} чел-ч → {W_N}, машинисты {M_H} чел-ч → {M_N}")
print(f"  + сварщики {SVAR_N} + ИТР {ITR_N} = {PEOPLE} чел  (ТЭП ПОС: 97 — сходится)")

RATES = [
    ("Рабочие основного производства", W_N, D("7500")),
    ("Машинисты (все механизмы и транспорт)", M_N, D("9500")),
    ("Сварщики ВОЛС / наладчики", SVAR_N, D("12000")),
    ("ИТР (РП, ПТО, геодезист, механик, мастер)", ITR_N, D("11000")),
]
TAX_K = Q2(D("1") / D("0.87") * D("1.302"))
fot_rows, FOT_SM = [], D("0")
for name, cnt, rate in RATES:
    t = D(cnt) * rate * D(DAYS)
    FOT_SM += t
    fot_rows.append(dict(name=name, cnt=cnt, rate=rate, total=Q2(t)))
FOT_SM = Q2(FOT_SM)
FOT_FULL = Q2(FOT_SM * TAX_K)
TAX_FOT = FOT_FULL - FOT_SM

# ============================================================ 2. ПАРК по табл. 5.1 ПОС (этап 8.1.1)
# Колонка «Этап 8.1.1» прочитана по координатам текста PDF.
PARK = [
    # главы 1–7
    ("Установка направленного бурения 500 кН", 3, D("38000000"), "своя"),
    ("Экскаватор гусеничный 0,65 м3", 9, D("8500000"), "своя"),
    ("Бентонито-смесительный комплекс на КамАЗ", 3, D("7000000"), "своя"),
    ("Лаборатория ЛИОК на КамАЗ", 3, D("6000000"), "своя"),
    ("Трубоукладчик 6,3 т", 2, D("4500000"), "аренда"),
    ("Бульдозер 96 кВт (130 л.с.)", 1, D("12000000"), "своя"),
    ("Бульдозер 79 кВт (108 л.с.)", 1, D("9500000"), "своя"),
    ("Бульдозер 132 кВт (180 л.с.)", 1, D("15500000"), "своя"),
    ("Трактор Т-170 (кабелеукладка)", 1, D("6500000"), "своя"),
    ("Экскаватор шнекороторный 79 кВт", 1, D("7500000"), "аренда"),
    ("Вышка телескопическая 25 м", 1, D("6500000"), "аренда"),
    ("Плавучая площадка сборно-разборная 29 т", 1, D("5500000"), "аренда"),
    ("Машина монтажная на ГАЗ-66", 1, D("2500000"), "своя"),
    ("Экскаватор импортный 2,5 м3", 1, D("19000000"), "своя"),
    ("Подъёмник гидравлический 10 м", 1, D("3200000"), "аренда"),
    ("Илососная машина КО-560", 1, D("5000000"), "своя"),
    ("Автопогрузчик 5 т", 1, D("3200000"), "аренда"),
    ("Автокран 16 т", 1, D("12500000"), "аренда"),
    ("Установка ручной дуговой сварки", 1, D("450000"), "своя"),
    # глава 8 — зимник
    ("Бульдозер 79 кВт, 2 смены (зимник)", 8, D("9500000"), "своя"),
    ("Бульдозер 59 кВт", 1, D("7500000"), "своя"),
    ("Трактор 79 кВт, 2 смены", 2, D("5000000"), "аренда"),
    ("Каток прицепной 25 т", 2, D("4200000"), "своя"),
    ("Автогрейдер 99 кВт", 1, D("12500000"), "аренда"),
    ("Машина поливомоечная 6000 л", 1, D("3200000"), "своя"),
    ("Компрессор 5 м3/мин", 1, D("1600000"), "своя"),
    ("Лебедка электрическая 1,25 т", 1, D("280000"), "своя"),
    ("Аппарат газовой сварки", 1, D("180000"), "своя"),
    # электростанции
    ("Электростанция 60 кВт", 2, D("1700000"), "своя"),
    ("Электростанция 100 кВт", 2, D("2600000"), "своя"),
    ("Электростанция 200 кВт", 2, D("4200000"), "своя"),
    # колесная техника
    ("Автосамосвал 20 т", 13, D("12500000"), "своя"),
    ("Автосамосвал 10 т", 1, D("7500000"), "своя"),
    ("Автомобиль бортовой 10 т", 1, D("6200000"), "своя"),
    ("Лесовоз", 1, D("5200000"), "аренда"),
    ("Автоцистерна для воды 10 м3", 4, D("5200000"), "своя"),
    ("Вакуумная машина 10 м3", 2, D("6500000"), "своя"),
    ("Топливозаправщик 10 м3", 5, D("5400000"), "своя"),
    ("Седельный тягач 40 т с полуприцепом", 1, D("12500000"), "аренда"),
    ("Седельный тягач 19 т с полуприцепом", 2, D("8500000"), "аренда"),
    ("Автовахта на 32 чел", 4, D("8500000"), "своя"),
    ("Передвижная ремонтная мастерская", 2, D("5500000"), "своя"),
]
UNITS = sum(c for _, c, _, _ in PARK)
OWN_VAL = sum(D(c) * p for _, c, p, k in PARK if k == "своя")
RENT_VAL = sum(D(c) * p for _, c, p, k in PARK if k == "аренда")
OWN_CNT = sum(c for _, c, _, k in PARK if k == "своя")
RENT_CNT = sum(c for _, c, _, k in PARK if k == "аренда")

# Амортизация своей части: 5 лет × 250 дн = 1250 дн, проект 300 дн
AMORT = Q2(OWN_VAL * D(DAYS) / (D("5") * D("250")))
REPAIR = Q2(AMORT * D("0.35"))          # ремонт/ТО в Арктике дороже — 35 %
INSUR = Q2(OWN_VAL * D("0.015") * D(DAYS) / D("365"))
# Аренда недостающей части: 2,5 % от стоимости в месяц
RENT = Q2(RENT_VAL * D("0.025") * D(MES))
TECH = AMORT + REPAIR + INSUR + RENT

# ============================================================ 3. Остальное
GSM = Q2(D("2192.63") * D("92000"))     # ПОС п. 5.1
LIVE = Q2(D(PEOPLE) * D(DAYS) * D("2300"))
FOOD = Q2(D(PEOPLE) * D(DAYS) * D("1500"))
DELIVERY, PEREB = Q2(D("32000000")), Q2(D("46000000"))

CABLE = Q2(L_KM * D("1.03") * D("430000"))
SAND = Q2(V_SAND * D("600"))            # ТОЛЬКО карьер! возка — в технике
SAND_HAUL = Q2(V_SAND * D("2000"))      # справочно: сколько ушло в технику/ГСМ
PIPE = Q2(GNB * D("2") * D("780"))
TAPE = Q2(n(L["vols"]["l_m"]) * D("1.05") / D("100") * D("1850"))
BENT = Q2(n(L["vols"]["gnb_bent"]) * D("24500"))
OTKHOD = Q2(n(L["vols"]["v_otkhod"]) * D("16010.26"))
MAT = CABLE + SAND + PIPE + TAPE + BENT + OTKHOD

PROCH = D("42000000") + D("18000000") + D("25000000") + D("12000000") + D("12600000") + D("8000000")

DIRECT = FOT_FULL + GSM + TECH + LIVE + FOOD + DELIVERY + PEREB + MAT + PROCH
OVERHEAD = Q2(DIRECT * D("0.10"))
NEPR = Q2((DIRECT + OVERHEAD) * D("0.05"))
COST = DIRECT + OVERHEAD + NEPR

KP_NO = n(L["sums"]["kp_no"]); KP_DISC = n(L["sums"]["kp_disc"]); SMETA = n(L["sums"]["total"])

W = 96
print("=" * W)
print("ФИНАЛЬНАЯ СЕБЕСТОИМОСТЬ (исправлены парк и численность)")
print("=" * W)
print(f"\n1. ФОТ — {PEOPLE} чел × {DAYS} дн")
for r in fot_rows:
    print(f"   {r['name'][:48]:<50} {r['cnt']:>3} × {r['rate']:>6} = {r['total']:>15,.0f}")
print(f"   {'ФОТ на руки':<50} {'':>3}   {'':>6}   {FOT_SM:>15,.0f}")
print(f"   {'+ налоги ×1,4966':<50} {'':>3}   {'':>6}   {TAX_FOT:>15,.0f}")
print(f"   {'ФОТ полная стоимость':<50} {'':>3}   {'':>6}   {FOT_FULL:>15,.0f}")

print(f"\n2. ГСМ {n('2192.63'):,.0f} т × 92 000 ₽/т (ПОС п.5.1)   {GSM:>15,.0f}")

print(f"\n3. ТЕХНИКА — {UNITS} ед. по табл. 5.1 ПОС")
print(f"   своя: {OWN_CNT} ед. на {OWN_VAL:,.0f} ₽ | арендуемая: {RENT_CNT} ед. на {RENT_VAL:,.0f} ₽")
print(f"   амортизация своей части (300 дн из 1250)          {AMORT:>15,.0f}")
print(f"   ремонт и ТО 35 %                                   {REPAIR:>15,.0f}")
print(f"   страхование 1,5 % годовых                          {INSUR:>15,.0f}")
print(f"   аренда недостающей части (2,5 %/мес × 10)          {RENT:>15,.0f}")
print(f"   ИТОГО ТЕХНИКА                                      {TECH:>15,.0f}")

print(f"\n4. Проживание {PEOPLE}×{DAYS}×2 300                      {LIVE:>15,.0f}")
print(f"   Питание    {PEOPLE}×{DAYS}×1 500                      {FOOD:>15,.0f}")
print(f"5. Доставка людей / перебазировка техники             {DELIVERY+PEREB:>15,.0f}")
print(f"6. Материалы:")
print(f"   кабель {L_KM*D('1.03'):,.0f} км × 430 000                   {CABLE:>15,.0f}")
print(f"   песок (только карьер) {V_SAND:,.0f} × 600              {SAND:>15,.0f}")
print(f"   труба ПЭ, лента, бентонит                        {PIPE+TAPE+BENT:>15,.0f}")
print(f"   вывоз отходов {n(L['vols']['v_otkhod']):,.0f} м3 × 16 010,26           {OTKHOD:>15,.0f}")
print(f"   ИТОГО материалы                                  {MAT:>15,.0f}")
print(f"7. Прочие (ВЗиС, ПНР, охрана, стройконтроль, переправы) {PROCH:>14,.0f}")

print(f"\n   ПРЯМЫЕ                                          {DIRECT:>15,.0f}")
print(f"   Накладные 10 %                                  {OVERHEAD:>15,.0f}")
print(f"   Непредвиденные 5 %                              {NEPR:>15,.0f}")
print(f"   СЕБЕСТОИМОСТЬ                                   {COST:>15,.0f}")
print(f"   на 1 км                                         {Q2(COST/L_KM):>15,.0f}")

print("=" * W)
print("СРАВНЕНИЕ")
print("=" * W)
print(f"   Цена КП с НДС 22 %                              {n(L['sums']['kp_vat']):>15,.0f}")
print(f"   Цена без НДС                                    {KP_NO:>15,.0f}")
print(f"   После скидки 100 млн                            {KP_DISC:>15,.0f}")
print(f"   Себестоимость                                   {COST:>15,.0f}")
print(f"   ИХ ПРИБЫЛЬ                                      {Q2(KP_DISC-COST):>15,.0f}  {Q2((KP_DISC-COST)/KP_DISC*100):>6} %")
print(f"   чистая после налога 25 %                        {Q2((KP_DISC-COST)*D('0.75')):>15,.0f}")
print(f"   на 1 км цены / себестоимости                    {Q2(KP_DISC/L_KM):,.0f} / {Q2(COST/L_KM):,.0f}")
print("=" * W)

out = os.path.join(HERE, "_cost_final.json")
def s(x): return str(x) if isinstance(x, D) else x
with open(out, "w", encoding="utf-8") as f:
    json.dump(dict(
        fot_rows=[{k: s(v) for k, v in r.items()} for r in fot_rows],
        fot_sm=s(FOT_SM), tax_fot=s(TAX_FOT), fot_full=s(FOT_FULL),
        w_n=W_N, m_n=M_N, svar_n=SVAR_N, itr_n=ITR_N, people=PEOPLE,
        park=[[a, b, s(c), dd] for a, b, c, dd in PARK],
        units=UNITS, own_cnt=OWN_CNT, rent_cnt=RENT_CNT,
        own_val=s(OWN_VAL), rent_val=s(RENT_VAL),
        amort=s(AMORT), repair=s(REPAIR), insur=s(INSUR), rent=s(RENT), tech=s(TECH),
        gsm=s(GSM), live=s(LIVE), food=s(FOOD), delivery=s(DELIVERY), pereb=s(PEREB),
        cable=s(CABLE), sand=s(SAND), sand_haul=s(SAND_HAUL), pipe=s(PIPE),
        tape=s(TAPE), bent=s(BENT), otkhod=s(OTKHOD), mat=s(MAT),
        proch=s(PROCH), direct=s(DIRECT), overhead=s(OVERHEAD), nepr=s(NEPR),
        cost=s(COST), per_km=s(Q2(COST/L_KM)),
        kp_vat=s(n(L['sums']['kp_vat'])), kp_no=s(KP_NO), kp_disc=s(KP_DISC),
        margin=s(Q2(KP_DISC-COST)), margin_pct=s(Q2((KP_DISC-COST)/KP_DISC*100)),
        margin_net=s(Q2((KP_DISC-COST)*D('0.75'))),
        smeta=s(SMETA), mes=MES, days=DAYS,
    ), f, ensure_ascii=False, indent=2)
print("wrote", out)
