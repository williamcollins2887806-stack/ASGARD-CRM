# -*- coding: utf-8 -*-
"""Полный дамп листа ДДС: что в какой колонке."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

wb = load_workbook(r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\17_График_работ_и_ДДС.xlsx",
                   data_only=True)
print("листы:", wb.sheetnames)
ws = wb["Движение денег"]
print(f"\nmax_row={ws.max_row}, max_col={ws.max_column}\n")
for r in range(1, ws.max_row + 1):
    parts = []
    for c in range(1, ws.max_column + 1):
        v = ws.cell(row=r, column=c).value
        if v not in (None, ""):
            if isinstance(v, float):
                parts.append(f"C{c}={v:,.1f}")
            else:
                parts.append(f"C{c}={str(v)[:26]}")
    if parts:
        print(f"R{r:<3} " + " | ".join(parts))
