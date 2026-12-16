# -*- coding: utf-8 -*-
"""ВОР 8.1.1 — полный список объёмов работ."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\ВОР 8.1.1 Этап.xlsx"
wb=load_workbook(F, data_only=True)
ws=wb["ВР"]
print(f"«ВР» {ws.max_row}×{ws.max_column}\n")
print("="*104)
for r in range(1, ws.max_row+1):
    vals=[]
    for c in range(1, min(ws.max_column+1, 6)):
        v=ws.cell(r,c).value
        if v is None: continue
        if isinstance(v,float): vals.append(f"{v:,.4f}")
        else: vals.append(str(v).replace("\n"," ")[:70])
    if vals:
        print(f"r{r:>3}| " + " | ".join(vals)[:190])
