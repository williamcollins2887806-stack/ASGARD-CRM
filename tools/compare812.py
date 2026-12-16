# -*- coding: utf-8 -*-
"""Сравнение удельных цен: 8.1.2 против нашей 8.1.1 без зимника и ГНБ."""
import glob, os, re, sys
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D, ROUND_HALF_UP
import xlrd

Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
D_ = r"C:\Users\Nikita-ASGARD\Downloads\_smeti_812"
files = sorted(glob.glob(os.path.join(D_, "*BL_*.xls")))
M = D("1000000"); NDS = D("1.22")

def total_of(p):
    wb = xlrd.open_workbook(p, formatting_info=False)
    sh = wb.sheet_by_index(0)
    for r in range(sh.nrows):
        if re.search(r"ВСЕГО по смете", str(sh.cell_value(r, 0)), re.I):
            nums = [sh.cell_value(r, c) for c in range(sh.ncols)
                    if isinstance(sh.cell_value(r, c), float) and sh.cell_value(r, c) > 0]
            return D(str(max(nums))) if nums else D("0")
    return D("0")

groups = {}
for p in files:
    m = re.search(r"_(\d+)-(\d+)-(\d+)_", os.path.basename(p))
    code = m.group(1) + "-" + m.group(2) if m else "?"
    t = total_of(p)
    groups.setdefault(code, D("0"))
    groups[code] += t

print("=" * 104)
print("СМЕТЫ 8.1.2 ПО РАЗДЕЛАМ (цены 2025 г.)")
print("=" * 104)
NAMES = {"1-2": "Техническая рекультивация 66,1 га",
         "1-4": "Биологическая рекультивация 66,1 га",
         "1-6": "Организация рельефа ВЗиС",
         "1-8": "Тех. рекультивация ВЗиС",
         "1-10": "Био. рекультивация ВЗиС",
         "5-2": "Кабельные линии КЛС1-4 + земля + материалы",
         "5-3": "Узел связи КС-1 Байдарацкая",
         "5-4": "Промбаза КС-1 Байдарацкая",
         "5-5": "Промбаза КС-2 Ярынская"}
tot = D("0")
for k in sorted(groups):
    tot += groups[k]
    print(f"  {k:<8}{NAMES.get(k, ''):<46}{groups[k]/M:>14,.1f}")
print("-" * 104)
print(f"  {'ИТОГО':<54}{tot/M:>14,.1f}")
print(f"  {'НМЦ с НДС':<54}{D('589016237')/M:>14,.1f}")
print(f"  {'НМЦ без НДС':<54}{D('589016237')/NDS/M:>14,.1f}")
print(f"  {'Кратность (НМЦ/сметы)':<54}{D('589016237')/NDS/tot:>14,.2f}")

# линейная часть = только 5-2
LIN = groups.get("5-2", D("0"))
UZLY = tot - LIN
print(f"\n  Линейная часть (5-2):  {LIN/M:>10,.1f} млн  = {LIN/D('45.173')/M:>8,.2f} млн/км (45,173 км)")
print(f"  Узлы связи и промбазы: {UZLY/M:>10,.1f} млн")

# наша цена
OUR_VAT = D("1630000000")
OUR_NO = Q2(OUR_VAT / NDS)
ZIM = Q2(D("470000000") / NDS)
GNB = Q2(D("420000000") / NDS)
OUR_REST = OUR_NO - ZIM - GNB
KM_OUR = D("160.182")
KM_812 = D("45.173")

print("\n" + "=" * 104)
print("МЕТОД 1: НАША ЦЕНА МИНУС ЗИМНИК И ГНБ, ПЕРЕСЧЁТ ПО КИЛОМЕТРАМ")
print("=" * 104)
print(f"  Наша цена без НДС            {OUR_NO/M:>14,.1f}")
print(f"  минус зимник (470 с НДС)     {-ZIM/M:>13,.1f}")
print(f"  минус ГНБ (420 с НДС)        {-GNB/M:>13,.1f}")
print(f"  = остальное                  {OUR_REST/M:>14,.1f}  на {KM_OUR} км")
print(f"  Удельная цена                {OUR_REST/KM_OUR/M:>14,.2f} млн/км")
print()
k = D("589016237") / NDS / tot      # кратность НМЦ к сметам
lin_no = LIN * k
print(f"  8.1.2 линейная часть без НДС {lin_no/M:>14,.1f}  на {KM_812} км")
print(f"  Удельная цена                {lin_no/KM_812/M:>14,.2f} млн/км")
print()
ratio = (lin_no / KM_812) / (OUR_REST / KM_OUR)
print(f"  ОТНОШЕНИЕ удельных цен:      {ratio:>14,.2f} раза")
print(f"  То есть 8.1.2 дороже на километр в {ratio:.1f} раза.")

print("\n" + "=" * 104)
print("МЕТОД 2: ОТ 8.1.2 К НАШЕЙ ЦЕНЕ")
print("=" * 104)
scaled = lin_no / KM_812 * KM_OUR
print(f"  Линейная часть 8.1.2 на наши {KM_OUR} км: {scaled/M:>10,.1f}")
print(f"  плюс зимник и ГНБ:                        {(ZIM+GNB)/M:>10,.1f}")
print(f"  = итого                                   {(scaled+ZIM+GNB)/M:>10,.1f}")
print(f"  Наша цена без НДС:                        {OUR_NO/M:>10,.1f}")
print(f"  Расхождение:                              {(scaled+ZIM+GNB-OUR_NO)/M:>+10,.1f}")
print(f"  в процентах:                              {(scaled+ZIM+GNB)/OUR_NO*100-100:>+10,.0f} %")
