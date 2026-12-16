# -*- coding: utf-8 -*-
"""Читаю форму КП 8.1.2 — как заказчик группирует работы."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
import xlrd

p = r"C:\Users\Nikita-ASGARD\Downloads\96027245_Форма_КП_8.1.2.xls"
wb = xlrd.open_workbook(p, formatting_info=False)
print("листов:", wb.nsheets, wb.sheet_names())
for si in range(wb.nsheets):
    sh = wb.sheet_by_index(si)
    print(f"\n{'='*100}\nЛИСТ {si}: {sh.name} — {sh.nrows} x {sh.ncols}\n{'='*100}")
    for r in range(min(sh.nrows, 70)):
        vals = []
        for c in range(min(sh.ncols, 9)):
            v = sh.cell_value(r, c)
            if v not in ("", None):
                if isinstance(v, float):
                    vals.append(f"{v:,.2f}".replace(",", " "))
                else:
                    vals.append(str(v).replace("\n", " ")[:62])
        if vals:
            print(f"R{r:<3} " + " | ".join(vals))
