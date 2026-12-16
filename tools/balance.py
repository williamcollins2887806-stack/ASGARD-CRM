# -*- coding: utf-8 -*-
"""Полный баланс проекта: было/стало по позициям, что не учитывает смета Газпрома."""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
HERE = os.path.dirname(os.path.abspath(__file__))
MD = json.load(open(os.path.join(HERE, "_model.json"), encoding="utf-8"))
A = json.load(open(os.path.join(HERE, "_add1427.json"), encoding="utf-8"))
L = json.load(open(os.path.join(HERE, "_lsr2.json"), encoding="utf-8"))
M = D("1000000"); n = lambda v: D(str(v))
NDS = D("1.22")

G_IG = n(MD["gnb"]["igor_no"]); Z_IG = n(MD["zim"]["igor_no"])
G_COST = n(MD["gnb"]["cost"]); Z_COST = n(MD["zim"]["cost"])
G_PR = n(MD["gnb"]["price"]); Z_PR = n(MD["zim"]["price"])
T_PR = n(MD["transheya"]["price"]); T_COST = n(MD["transheya"]["cost"])

KP_VAT = D("2265956740")
CUT_VAT = D("1630000000")
print("=" * 118)
print("1. ИЗНАЧАЛЬНО И СТАЛО")
print("=" * 118)
print(f"КП № 11/402                {KP_VAT:>18,.0f} с НДС")
print(f"Согласовано                {CUT_VAT:>18,.0f} с НДС")
print(f"Срезано                    {KP_VAT-CUT_VAT:>18,.0f}  ({(KP_VAT-CUT_VAT)/KP_VAT*100:.1f} %)")
print(f"Коэффициент                {CUT_VAT/KP_VAT:>18.4f}")
print(f"\nКП без НДС                 {KP_VAT/NDS:>18,.0f}")
print(f"Согласовано без НДС        {CUT_VAT/NDS:>18,.0f}")

SMETY = n(A["smety"]); ADD = n(A["add"])
print("\n" + "=" * 118)
print("2. СМЕТА ГАЗПРОМА 430 МЛН — ЧТО НЕ УЧИТЫВАЕТ")
print("=" * 118)
print(f"Главы 1-7, цены 01.01.2025  {SMETY:>16,.0f}  ← это смета Газпрома")
print(f"Надбавка сверху             {ADD:>16,.0f}")
print(f"ИТОГО без НДС               {SMETY+ADD:>16,.0f}")
print()
ITEMS = [
    ("Индекс перевода цен 2025 → IV кв. 2026", D("94683.35")),
    ("Зимняя автодорога 120 км (глава 8)", D("285222.06")),
    ("Временные здания и сооружения 7 %", D("56719.90")),
    ("Содержание зимника, 2 сезона (глава 9)", D("224907.41")),
    ("Зимнее удорожание 25 %", D("272977.89")),
    ("Доставка персонала 5 %", D("54595.58")),
    ("Проживание и питание 22 %", D("240220.55")),
    ("Перебазировка техники 10 %", D("109191.46")),
    ("Инфляция до I кв. 2028 (×1,05)", D("88444.84")),
]
print(f"{'Чего нет в смете Газпрома':<52}{'млн ₽':>14}{'доля':>10}")
print("-" * 78)
for nm, v in ITEMS:
    print(f"{nm:<52}{v/1000:>14,.1f}{v/1000/(ADD/1000)*100:>9.1f}%")
print("-" * 78)
print(f"{'ИТОГО надбавка':<52}{ADD/1000:>14,.1f}")

print("\n" + "=" * 118)
print("3. СЕБЕСТОИМОСТЬ СУБЧИКОВ И РАЗНИЦА С ИГОРЕМ")
print("=" * 118)
print(f"{'':<24}{'Себес':>13}{'+30 %':>13}{'Игорь б/НДС':>15}{'Игорь с НДС':>15}{'Разница':>13}")
print("-" * 96)
print(f"{'ГНБ':<24}{G_COST/M:>13,.1f}{G_PR/M:>13,.1f}{G_IG/M:>15,.1f}"
      f"{D('420000000')/M:>15,.1f}{(G_IG-G_PR)/M:>+13,.1f}")
print(f"{'Зимник':<24}{Z_COST/M:>13,.1f}{Z_PR/M:>13,.1f}{Z_IG/M:>15,.1f}"
      f"{D('470000000')/M:>15,.1f}{(Z_IG-Z_PR)/M:>+13,.1f}")
print("-" * 96)
print(f"{'ИТОГО':<24}{(G_COST+Z_COST)/M:>13,.1f}{(G_PR+Z_PR)/M:>13,.1f}"
      f"{(G_IG+Z_IG)/M:>15,.1f}{D('890000000')/M:>15,.1f}"
      f"{((G_IG+Z_IG)-(G_PR+Z_PR))/M:>+13,.1f}")

# ---------------------------------------------------------------- наш фронт
print("\n" + "=" * 118)
print("4. НАШ ФРОНТ: траншея, кабель, городок")
print("=" * 118)
# кабель и городок — из сметы (ФЕР, уже в рыночных ценах)
CABLE = D("108118058")
CAMP = D("95745340")
PNR = D("13162614")
SHARED = D("62975000")
# пересчёт части «люди» на реальные ставки невозможен без ФЕР-разбивки,
# поэтому берём смету как есть и добавляем резерв 15 % на северные ставки
ESC = D("1.15")
OURS = (CABLE + CAMP + PNR + SHARED) * ESC

def pack(d):
    z = Q2(d * D("0.06")); p = Q2((d + z) * D("0.02")); return d + z + p

T_FULL = pack(T_PR)
O_FULL = pack(OURS)
print(f"{'Траншея (по схеме Игоря, +30 %)':<44}{T_PR/M:>14,.1f} → с зимн./непредв. {T_FULL/M:,.1f}")
print(f"{'  себестоимость траншеи':<44}{T_COST/M:>14,.1f}")
print(f"{'Кабель, муфты, КИП, ПНР':<44}{CABLE/M:>14,.1f}")
print(f"{'Городок ВЗиС + проживание/питание':<44}{CAMP/M:>14,.1f}")
print(f"{'ПНР':<44}{PNR/M:>14,.1f}")
print(f"{'Общие затраты':<44}{SHARED/M:>14,.1f}")
print(f"{'  итого база × 1,15 (северный резерв)':<44}{OURS/M:>14,.1f}")
print(f"{'  с зимним 6 % и непредвиденными 2 %':<44}{O_FULL/M:>14,.1f}")

# ---------------------------------------------------------------- баланс
print("\n" + "=" * 118)
print("5. БАЛАНС ПРОЕКТА")
print("=" * 118)
REV = CUT_VAT / NDS
SUB = G_IG + Z_IG
print(f"Выручка без НДС                      {REV:>18,.0f}")
print(f"Минус ГНБ (Игорь)                     {-G_IG:>18,.0f}")
print(f"Минус зимник (Игорь)                  {-Z_IG:>18,.0f}")
print(f"Остаток на наш фронт                  {REV-SUB:>18,.0f}")
print(f"Наш фронт: траншея + кабель + городок {O_FULL+T_FULL:>18,.0f}")
res = REV - SUB - O_FULL - T_FULL
print(f"{'РЕЗУЛЬТАТ (идеальный случай)':<38}{res:>18,.0f}")

# минус непредвиденные (если не докажем)
NEPR = (O_FULL + T_FULL) * D("0.02") / D("1.02")
LOSS = (O_FULL + T_FULL) * D("0.02")
print(f"\nМинус непредвиденные 2 % (если не докажем)  {-NEPR:>16,.0f}")
print(f"Минус потеря выработки 2 %                  {-LOSS:>16,.0f}")
print(f"{'РЕЗУЛЬТАТ (нормальный исход)':<38}{res-NEPR-LOSS:>18,.0f}")

json.dump(dict(
    kp_vat=str(KP_VAT), cut_vat=str(CUT_VAT), cut_ratio=str(CUT_VAT/KP_VAT),
    rev_no=str(REV), smety=str(SMETY), add=str(ADD),
    gnb=dict(cost=str(G_COST), price=str(G_PR), igor_no=str(G_IG)),
    zim=dict(cost=str(Z_COST), price=str(Z_PR), igor_no=str(Z_IG)),
    transheya=dict(cost=str(T_COST), price=str(T_PR), full=str(T_FULL)),
    ours=dict(cable=str(CABLE), camp=str(CAMP), pnr=str(PNR), shared=str(SHARED),
              base=str(OURS), full=str(O_FULL)),
    sub=str(SUB), res_ideal=str(res), nepr=str(NEPR), loss=str(LOSS),
    res_normal=str(res - NEPR - LOSS),
    items=[[a, str(b)] for a, b in ITEMS],
), open(os.path.join(HERE, "_balance.json"), "w", encoding="utf-8"),
    ensure_ascii=False, indent=2)
print(f"\nwrote _balance.json")
