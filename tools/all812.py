# -*- coding: utf-8 -*-
"""Итоги всех 82 смет 8.1.2 — строка «ВСЕГО по смете»."""
import glob, os, sys, re
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D
import xlrd

D_ = r"C:\Users\Nikita-ASGARD\Downloads\_smeti_812"
files = sorted(glob.glob(os.path.join(D_, "*BL_*.xls")))
print("локальных смет:", len(files))

def code_of(name):
    m = re.search(r"_(\d+-\d+-\d+)_", name)
    return m.group(1) if m else "?"

rows = []
for p in files:
    try:
        wb = xlrd.open_workbook(p, formatting_info=False)
        sh = wb.sheet_by_index(0)
    except Exception:
        continue
    code = code_of(os.path.basename(p))
    total = None
    for r in range(sh.nrows):
        first = str(sh.cell_value(r, 0))
        if re.search(r"ВСЕГО по смете", first, re.I):
            nums = [sh.cell_value(r, c) for c in range(sh.ncols)
                    if isinstance(sh.cell_value(r, c), float) and sh.cell_value(r, c) > 0]
            if nums:
                total = max(nums)
            break
    rows.append((code, os.path.basename(p), total))

rows.sort(key=lambda x: (x[0].split("-")[0], x[0]))
print("\n" + "=" * 104)
print("ИТОГИ СМЕТ 8.1.2")
print("=" * 104)
s = D("0"); got = 0; miss = []
for code, name, t in rows:
    if t:
        s += D(str(t)); got += 1
        print(f"  {code:<12}{D(str(t)):>16,.2f}")
    else:
        miss.append(code)
print("-" * 104)
print(f"  Смет с итогом: {got} из {len(rows)}")
if miss:
    print(f"  Без итога: {', '.join(miss)}")
print(f"  СУММА: {s:,.2f}")
print(f"\n  Начальная цена тендера: 589 016 237,00")
print(f"  Разница:                {D('589016237') - s:,.2f}")
