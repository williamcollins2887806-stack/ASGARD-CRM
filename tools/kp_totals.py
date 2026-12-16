# -*- coding: utf-8 -*-
"""Итоговые строки формы КП 8.1.2."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
import xlrd

p = r"C:\Users\Nikita-ASGARD\Downloads\96027245_Форма_КП_8.1.2.xls"
wb = xlrd.open_workbook(p, formatting_info=False)
sh = wb.sheet_by_index(0)
print(f"строк {sh.nrows}, колонок {sh.ncols}\n")
for r in range(90, sh.nrows):
    vals = []
    for c in range(min(sh.ncols, 13)):
        v = sh.cell_value(r, c)
        if v not in ("", None):
            if isinstance(v, float):
                vals.append(f"{v:,.2f}".replace(",", " "))
            else:
                vals.append(str(v).replace("\n", " ")[:70])
    if vals:
        print(f"R{r:<4} " + " | ".join(vals))
