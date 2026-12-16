# -*- coding: utf-8 -*-
"""Что входит в линейную часть 8.1.2 vs нашу. Километры и воолокна."""
import glob, os, re, sys
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D
import xlrd

D_ = r"C:\Users\Nikita-ASGARD\Downloads\_smeti_812"
M = D("1000000")

# 5-2 = кабельные линии. Найдём сметы 5-2 и их состав
files = sorted(glob.glob(os.path.join(D_, "*BL_5-2-*.xls")))
print("смет 5-2:", len(files))

def total_of(p):
    wb = xlrd.open_workbook(p, formatting_info=False)
    sh = wb.sheet_by_index(0)
    for r in range(sh.nrows):
        if re.search(r"ВСЕГО по смете", str(sh.cell_value(r, 0)), re.I):
            nums = [sh.cell_value(r, c) for c in range(sh.ncols)
                    if isinstance(sh.cell_value(r, c), float) and sh.cell_value(r, c) > 0]
            return D(str(max(nums))) if nums else D("0")
    return D("0")

print(f"\n{'смета':<16}{'сумма, млн':>14}")
rows = []
for p in files:
    m = re.search(r"_(5-2-\d+)_", os.path.basename(p))
    code = m.group(1) if m else "?"
    t = total_of(p)
    rows.append((code, t))
for code, t in sorted(rows, key=lambda x: int(x[0].split("-")[-1])):
    print(f"  {code:<14}{t/M:>14,.2f}")

# ищем в форме КП: сколько км кабеля и сколько волокон
print("\n" + "=" * 100)
print("СОСТАВ КАБЕЛЬНЫХ ЛИНИЙ 8.1.2 ПО ФОРМЕ КП")
print("=" * 100)
kp = r"C:\Users\Nikita-ASGARD\Downloads\96027245_Форма_КП_8.1.2.xls"
wb = xlrd.open_workbook(kp, formatting_info=False)
sh = wb.sheet_by_index(0)
km_total = 0.0
for r in range(sh.nrows):
    row = [str(sh.cell_value(r, c)) for c in range(min(sh.ncols, 9))]
    txt = " ".join(row)
    if "КАБЕЛЬНЫЕ ЛИНИИ СВЯЗИ" in txt.upper():
        m = re.search(r"\(([\d,\.]+)\s*КМ\)", txt, re.I)
        kmv = float(m.group(1).replace(",", ".")) if m else 0
        km_total += kmv
        name = [c for c in row if "КАБЕЛЬНЫЕ" in c.upper()]
        print(f"  R{r:<4}{kmv:>7.3f} км   {name[0][:70] if name else txt[:70]}")
print(f"\n  ИТОГО кабельных линий: {km_total:.3f} км")
