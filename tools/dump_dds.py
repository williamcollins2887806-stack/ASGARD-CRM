# -*- coding: utf-8 -*-
"""Поячеечный вывод строк ДДС, чтобы увидеть реальную раскладку."""
import sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

wb = load_workbook(r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\17_График_работ_и_ДДС.xlsx",
                   data_only=True)
ws = wb["Движение денег"]
print(f"max_col={ws.max_column}, max_row={ws.max_row}\n")

def dump(r):
    lbl = ws.cell(row=r, column=2).value
    print(f"\nR{r}: {lbl}")
    vals = []
    for c in range(4, ws.max_column + 1):
        v = ws.cell(row=r, column=c).value
        if v not in (None, "", 0):
            vals.append((c, v))
    print("  ", vals)
    s = sum(v for _, v in vals if isinstance(v, (int, float)))
    print(f"   сумма числовых ячеек: {s:,.1f}")

for r in (7, 8, 9, 10, 24, 25):
    dump(r)
