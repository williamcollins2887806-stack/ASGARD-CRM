# -*- coding: utf-8 -*-
"""Проверка фактических сумм в собранном файле."""
import sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
M = D("1000000")

wb = load_workbook(r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\17_График_работ_и_ДДС.xlsx",
                   data_only=True)
ws = wb["Движение денег"]
print("Строки листа ДДС с итогами:")
for r in range(1, ws.max_row + 1):
    lbl = ws.cell(row=r, column=2).value
    tot = ws.cell(row=r, column=3 + 20 + 1).value
    if lbl and tot is not None:
        try:
            print(f"  R{r:<3} {str(lbl)[:52]:<54}{float(tot):>12,.1f}")
        except Exception:
            pass
