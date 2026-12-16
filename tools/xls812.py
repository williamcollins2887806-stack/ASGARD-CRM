# -*- coding: utf-8 -*-
"""Читаю .xls (BIFF) через xlrd, вытаскиваю итоги смет 8.1.2."""
import glob, os, re, sys
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D
try:
    import xlrd
except ImportError:
    sys.exit("нет xlrd: pip install xlrd")

D_ = r"C:\Users\Nikita-ASGARD\Downloads\_smeti_812"
files = [f for f in sorted(glob.glob(os.path.join(D_, "*.xls")))
         if "BL_" in os.path.basename(f)]   # BL = локальная смета
print("локальных смет (BL):", len(files))

rows = []
for p in files:
    try:
        wb = xlrd.open_workbook(p, formatting_info=False)
    except Exception as e:
        print("  ошибка", os.path.basename(p), e)
        continue
    sh = wb.sheet_by_index(0)
    name = os.path.basename(p)
    code = name.split("_")[2].replace(".xls", "") if "_" in name else "?"
    # ищем строку с итогом
    tot = None
    title = ""
    for r in range(min(sh.nrows, 120)):
        vals = [sh.cell_value(r, c) for c in range(min(sh.ncols, 12))]
        txt = " ".join(str(v) for v in vals)
        if not title and re.search(r"ЛОКАЛЬНЫЙ|СМЕТА|на ", str(vals[0]), re.I) if False else False:
            pass
        if re.search(r"Всего по смете|Итого по смете|Сметная стоимость", txt, re.I):
            nums = [v for v in vals if isinstance(v, float) and v > 1000]
            if nums:
                tot = max(nums)
                break
    rows.append((code, name, tot, sh.nrows))

print("\n" + "=" * 100)
print("ИТОГИ ПО СМЕТАМ 8.1.2")
print("=" * 100)
s = D("0"); got = 0
for code, name, tot, nr in sorted(rows, key=lambda x: x[0]):
    if tot:
        s += D(str(tot)); got += 1
        print(f"  {code:<12}{D(str(tot)):>16,.2f}   {name}")
    else:
        print(f"  {code:<12}{'—':>16}   {name} (строк {nr})")
print("-" * 100)
print(f"  Сумма по {got} сметам: {s:,.2f}")
print(f"  Начальная цена тендера:  589 016 237,00")
