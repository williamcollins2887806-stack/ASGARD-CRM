# -*- coding: utf-8 -*-
"""Проверка непредвиденных и потери выработки + наши накладные."""
import json, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
HERE = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools"
B = json.load(open(HERE + r"\_balance.json", encoding="utf-8"))
FB = json.load(open(HERE + r"\_final_bal.json", encoding="utf-8"))
M = D("1000000"); n = lambda v: D(str(v))

REV = n(B["rev_no"])                       # 1 336 065 574 без НДС
OURS_FULL = n(B["ours"]["full"])           # наш фронт (кабель+городок+ПНР+общие)
T_FULL = n(B["transheya"]["full"])         # траншея
FULL_COST = OURS_FULL + T_FULL             # полная стоимость нашего фронта

print("=" * 100)
print("1. НЕПРЕДВИДЕННЫЕ 2 % — ОТ ЧЕГО СЧИТАТЬ")
print("=" * 100)
print(f"Выручка без НДС                        {REV:>16,.0f}")
print(f"Наш фронт (с зимним и непредв.)        {FULL_COST:>16,.0f}")
print()
print(f"2 % от выручки          {REV*D('0.02'):>16,.0f}   ← как считает директор")
print(f"2 % от нашего фронта    {FULL_COST*D('0.02'):>16,.0f}   ← как считал я (ошибка)")
print(f"2 % от 1 630 с НДС      {D('1630000000')*D('0.02'):>16,.0f}")

NEPR_RIGHT = Q2(REV * D("0.02"))
LOSS_RIGHT = Q2(REV * D("0.02"))
print(f"\nПРАВИЛЬНО: непредвиденные {NEPR_RIGHT:,.0f}, потеря выработки {LOSS_RIGHT:,.0f}")
print(f"Я занизил на {NEPR_RIGHT - n(FB['nepr']):,.0f} и {LOSS_RIGHT - n(FB['loss']):,.0f}")

# ---------------------------------------------------------------- накладные
print("\n" + "=" * 100)
print("2. НАШИ НАКЛАДНЫЕ: СТРОЙКОНТРОЛЬ + ОФИС")
print("=" * 100)
MONTHS = D("10")       # 300 дней вахты / 30
TAX = D("0.4966")

sk_zp = D("2") * D("300000") * MONTHS
sk_tax = Q2(sk_zp * TAX)
print(f"Стройконтроль: 2 инженера × 300 000 ₽/мес × {MONTHS:.0f} мес")
print(f"  ФОТ                   {sk_zp:>16,.0f}")
print(f"  налоги 49,66 %        {sk_tax:>16,.0f}")
print(f"  ИТОГО                 {sk_zp+sk_tax:>16,.0f}")

# авто: аренда пикапа в ЯНАО + ГСМ, на 2 человек одна машина
car_rent = D("180000") * MONTHS
car_fuel = D("60000") * MONTHS
car_maint = D("25000") * MONTHS
print(f"\nАвто на весь период: аренда 180 000 + ГСМ 60 000 + ТО 25 000 в месяц")
print(f"  аренда                {car_rent:>16,.0f}")
print(f"  ГСМ                   {car_fuel:>16,.0f}")
print(f"  ТО, ремонт            {car_maint:>16,.0f}")
CAR = car_rent + car_fuel + car_maint
print(f"  ИТОГО                 {CAR:>16,.0f}")

off_zp = D("2") * D("150000") * MONTHS
off_tax = Q2(off_zp * TAX)
print(f"\nОфис: 2 чел × 150 000 ₽/мес × {MONTHS:.0f} мес")
print(f"  ФОТ                   {off_zp:>16,.0f}")
print(f"  налоги                {off_tax:>16,.0f}")
print(f"  ИТОГО                 {off_zp+off_tax:>16,.0f}")

OVERHEAD = sk_zp + sk_tax + CAR + off_zp + off_tax
print(f"\nВСЕГО НАШИ НАКЛАДНЫЕ    {OVERHEAD:>16,.0f}")

# проживание и питание — на Игоре (экономия)
pers = D("2") * D("300") * (D("2300") + D("1500"))
print(f"\nПроживание и питание 2 чел × 300 дн — на Игоре: {pers:,.0f} (мы не платим)")

# ---------------------------------------------------------------- пересчёт
print("\n" + "=" * 100)
print("3. ПЕРЕСЧЁТ ИТОГА")
print("=" * 100)
IDEAL_OLD = n(B["res_ideal"])
print(f"Идеальный исход (было в отчёте)        {IDEAL_OLD:>16,.0f}")
print(f"Минус наши накладные (не были учтены)  {-OVERHEAD:>16,.0f}")
IDEAL_NEW = IDEAL_OLD - OVERHEAD
print(f"Идеальный, скорректированный           {IDEAL_NEW:>16,.0f}")
print()
print(f"Минус непредвиденные 2 % (не докажем)  {-NEPR_RIGHT:>16,.0f}")
print(f"Минус потеря выработки 2 %             {-LOSS_RIGHT:>16,.0f}")
NORMAL_NEW = IDEAL_NEW - NEPR_RIGHT - LOSS_RIGHT
print(f"{'НОРМАЛЬНЫЙ ИСХОД':<38}{NORMAL_NEW:>16,.0f}")

print(f"\nДля сравнения, в отчёте было: идеальный {IDEAL_OLD/M:,.1f}, "
      f"нормальный {n(B['res_normal'])/M:,.1f}")
print(f"Стало: идеальный {IDEAL_NEW/M:,.1f}, нормальный {NORMAL_NEW/M:,.1f}")
print(f"Разница в нормальном исходе: {(NORMAL_NEW-n(B['res_normal']))/M:+,.1f} млн")

# ---------------------------------------------------------------- у Игоря
print("\n" + "=" * 100)
print("4. У ИГОРЯ — СУБЧИКИ ФИКС")
print("=" * 100)
MAR_OWN = n(FB["mar_own"]); MAR_SUB = n(FB["mar_sub"])
print(f"Маржа на своих работах                 {MAR_OWN:>16,.0f}")
print(f"Подушка на субподряде (НЕТ, фикс)      {0:>16,.0f}")
print(f"{'ВСЕГО У ИГОРЯ':<38}{MAR_OWN:>16,.0f}")
print(f"Это {MAR_OWN/REV*100:.1f} % от выручки")
print(f"\nМинус его потери 2 % от его части:     {-(OURS_FULL+T_FULL)*D('0.02'):>16,.0f}")
print(f"Остаётся у него реально:               {MAR_OWN-(OURS_FULL+T_FULL)*D('0.02'):>16,.0f}")

json.dump(dict(
    nepr=str(NEPR_RIGHT), loss=str(LOSS_RIGHT),
    overhead=dict(sk_zp=str(sk_zp), sk_tax=str(sk_tax),
                  sk_total=str(sk_zp + sk_tax),
                  car_rent=str(car_rent), car_fuel=str(car_fuel),
                  car_maint=str(car_maint), car_total=str(CAR),
                  off_zp=str(off_zp), off_tax=str(off_tax),
                  off_total=str(off_zp + off_tax),
                  total=str(OVERHEAD), months=str(MONTHS)),
    pers=str(pers),
    ideal_old=str(IDEAL_OLD), ideal_new=str(IDEAL_NEW),
    normal_old=str(n(B["res_normal"])), normal_new=str(NORMAL_NEW),
    mar_own=str(MAR_OWN), profit_fix=str(MAR_OWN),
    profit_fix_after_loss=str(MAR_OWN - (OURS_FULL + T_FULL) * D("0.02")),
), open(HERE + r"\_fix42.json", "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print("\nwrote _fix42.json")
