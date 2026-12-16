# -*- coding: utf-8 -*-
"""Полное чтение одной сметы 8.1.2 — найти итог."""
import glob, os, sys, re
sys.stdout.reconfigure(encoding="utf-8")
import xlrd

cands = sorted(glob.glob(r"C:\Users\Nikita-ASGARD\Downloads\_smeti_812\*BL_40095165*.xls"))
if not cands:
    cands = sorted(glob.glob(r"C:\Users\Nikita-ASGARD\Downloads\_smeti_812\*BL_*5-2-1_*.xls"))
if not cands:
    cands = sorted(glob.glob(r"C:\Users\Nikita-ASGARD\Downloads\_smeti_812\*BL_*.xls"))
p = cands[0]
print("файл:", os.path.basename(p))
wb = xlrd.open_workbook(p, formatting_info=False)
sh = wb.sheet_by_index(0)
print(f"строк: {sh.nrows}, колонок: {sh.ncols}\n")

for r in range(sh.nrows):
    vals = []
    for c in range(min(sh.ncols, 10)):
        v = sh.cell_value(r, c)
        if v not in ("", None):
            if isinstance(v, float):
                vals.append(f"{v:,.2f}".replace(",", " "))
            else:
                vals.append(str(v).replace("\n", " ")[:74])
    if vals:
        print(f"R{r:<3} " + " | ".join(vals))
