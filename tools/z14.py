# -*- coding: utf-8 -*-
"""ФКП: месяцы, суммы, сроки."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\ФКП Этап 8.1.1.xlsx"
wb=load_workbook(F, data_only=True)
ws=wb["ФКП"]
print(f"{ws.max_row}×{ws.max_column}\n")

# ищем заголовки месяцев в первых строках
print("="*100)
print("ПОИСК МЕСЯЦЕВ (строки 1-20)")
print("="*100)
for r in range(1, 21):
    vals=[]
    for c in range(1, min(ws.max_column+1, 60)):
        v=ws.cell(r,c).value
        if v is not None:
            s=str(v).replace("\n"," ")[:22]
            vals.append(f"{c}:{s}")
    if vals: print(f"r{r:>2}| " + " | ".join(vals)[:260])
