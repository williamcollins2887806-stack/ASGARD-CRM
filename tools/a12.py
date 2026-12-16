# -*- coding: utf-8 -*-
"""Сводная ресурсы ГПР2 — машино-часы и человеко-часы."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

F = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\03_Сводная_ресурсы_ГПР2.xlsx"
wb = load_workbook(F, data_only=True)
print(f"Листы: {wb.sheetnames}")
for sh in wb.sheetnames:
    ws = wb[sh]
    print(f"\n{'#'*104}")
    print(f"ЛИСТ «{sh}»  {ws.max_row}×{ws.max_column}")
    print("#"*104)
    for r in range(1, min(ws.max_row+1, 70)):
        vals=[]
        for c in range(1, min(ws.max_column+1, 10)):
            v = ws.cell(r,c).value
            if v is None: continue
            vals.append(str(v)[:34])
        if vals:
            print(f"r{r:>2}| " + " | ".join(vals)[:210])
