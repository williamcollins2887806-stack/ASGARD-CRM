# -*- coding: utf-8 -*-
"""Точный пересчёт с правильными километрами 8.1.2 (120,941 км)."""
import glob, os, re, sys
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D, ROUND_HALF_UP
import xlrd

Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
D_ = r"C:\Users\Nikita-ASGARD\Downloads\_smeti_812"
M = D("1000000"); NDS = D("1.22")

files = sorted(glob.glob(os.path.join(D_, "*BL_*.xls")))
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
    key = (m.group(1) + "-" + m.group(2)) if m else "?"
    groups[key] = groups.get(key, D("0")) + total_of(p)

TOTAL_SM = sum(groups.values(), D("0"))
NMC = D("589016237"); NMC_NO = Q2(NMC / NDS)
K = NMC_NO / TOTAL_SM

print("=" * 106)
print("СМЕТЫ 8.1.2")
print("=" * 106)
for k in sorted(groups):
    print(f"  {k:<8}{groups[k]:>16,.2f}")
print(f"  {'ИТОГО':<8}{TOTAL_SM:>16,.2f}")
print(f"\n  НМЦ с НДС   {NMC:>16,.2f}")
print(f"  НМЦ без НДС {NMC_NO:>16,.2f}")
print(f"  Кратность НМЦ к сметам: {K:.3f}")

print("\n" + "=" * 106)
print("ПРАВИЛЬНЫЕ КИЛОМЕТРЫ")
print("=" * 106)
KM_812 = D("120.941")     # из формы КП, 11 участков
KM_OUR = D("160.182")     # наш этап
print(f"  8.1.2 кабельных линий: {KM_812} км (11 участков КЛС1–КЛС11)")
print(f"  Наш этап 8.1.1:        {KM_OUR} км (14 участков КЛС1–КЛС14)")

# линейная часть: только 5-2 (кабельные линии)
LIN_SM = groups.get("5-2", D("0"))
UZLY_SM = TOTAL_SM - LIN_SM
print(f"\n  5-2 (кабельные линии) в сметах: {LIN_SM/M:>8,.1f} млн")
print(f"  Узлы связи и промбазы:          {UZLY_SM/M:>8,.1f} млн")
print(f"  Доля линейной части:            {LIN_SM/TOTAL_SM*100:>8,.1f} %")

LIN_NO = Q2(LIN_SM * K)
print(f"\n  Линейная часть 8.1.2 без НДС:   {LIN_NO/M:>8,.1f} млн")
print(f"  Удельная:                       {LIN_NO/KM_812/M:>8,.2f} млн/км")

print("\n" + "=" * 106)
print("НАША ЦЕНА БЕЗ ЗИМНИКА И ГНБ")
print("=" * 106)
OUR_VAT = D("1630000000"); OUR_NO = Q2(OUR_VAT / NDS)
ZIM = Q2(D("470000000") / NDS); GNB = Q2(D("420000000") / NDS)
REST = OUR_NO - ZIM - GNB
print(f"  Наша цена без НДС:              {OUR_NO/M:>8,.1f}")
print(f"  минус зимник:                  {-ZIM/M:>8,.1f}")
print(f"  минус ГНБ:                     {-GNB/M:>8,.1f}")
print(f"  остальное:                      {REST/M:>8,.1f}")
print(f"  Удельная:                       {REST/KM_OUR/M:>8,.2f} млн/км")

r = (LIN_NO/KM_812) / (REST/KM_OUR)
print("\n" + "=" * 106)
print("ОТВЕТ")
print("=" * 106)
print(f"  Наша удельная:       {REST/KM_OUR/M:>8,.2f} млн/км")
print(f"  8.1.2 удельная:      {LIN_NO/KM_812/M:>8,.2f} млн/км")
print(f"  ОТНОШЕНИЕ:           {r:>8,.2f}")
print()
print(f"  Метод 1 (наше → 8.1.2): {REST/KM_OUR/LIN_NO*KM_812/M:>8,.1f} млн "
      f"против НМЦ {NMC_NO/M:,.1f} без НДС")
print(f"    расхождение: {(REST/KM_OUR*KM_812-LIN_NO)/M:>+8,.1f} млн "
      f"({(REST/KM_OUR*KM_812/LIN_NO-1)*100:>+.0f} %)")
print()
scaled = LIN_NO/KM_812*KM_OUR
print(f"  Метод 2 (8.1.2 → наше): {scaled/M:,.1f} + зимник {ZIM/M:,.1f} + ГНБ {GNB/M:,.1f} "
      f"= {(scaled+ZIM+GNB)/M:,.1f}")
print(f"    наша цена без НДС: {OUR_NO/M:,.1f}")
print(f"    расхождение: {(scaled+ZIM+GNB-OUR_NO)/M:>+8,.1f} млн "
      f"({(scaled+ZIM+GNB)/OUR_NO*100-100:>+.0f} %)")
