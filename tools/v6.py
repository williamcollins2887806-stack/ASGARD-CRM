# -*- coding: utf-8 -*-
"""ФКП: ищем числа в широком диапазоне колонок."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\ФКП Этап 8.1.1.xlsx"
wb=load_workbook(F, data_only=True)
ws=wb["ФКП"]
print(f"{ws.max_row}×{ws.max_column}\n")

# ищем любые числа
print("="*100)
print("ЧИСЛА В ФАЙЛЕ")
print("="*100)
cnt=0
for r in range(1, ws.max_row+1):
    for c in range(1, ws.max_column+1):
        v=ws.cell(r,c).value
        if isinstance(v,(int,float)) and v!=0:
            nm=ws.cell(r,4).value or ws.cell(r,1).value or ""
            print(f"  r{r:>3}c{c:>3}: {v:>20,.2f}   {str(nm)[:56]}")
            cnt+=1
print(f"\nВсего чисел: {cnt}")

print("\n"+"="*100)
print("ГЛАВЫ 8 и 9 — все колонки")
print("="*100)
for r in range(147, 200):
    vals=[]
    for c in range(1, 15):
        v=ws.cell(r,c).value
        if v is None: continue
        vals.append(f"c{c}={str(v)[:40]}")
    if vals: print(f"  r{r:>3}| " + " | ".join(vals)[:190])
