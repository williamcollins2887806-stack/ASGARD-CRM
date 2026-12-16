# -*- coding: utf-8 -*-
"""Чтение смет из Excel: все позиции ГНБ, трубы, длины, преграды."""
import sys, glob, re, os
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

D=r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы\смр\ексель"
files=sorted(glob.glob(D+r"\*.xlsx"))
print(f"Смет: {len(files)}\n")

# берём смету с ГНБ
target=[f for f in files if "5-1-1Р" in f][0]
print(f"Смотрю: {os.path.basename(target)}\n")
wb=load_workbook(target, data_only=True)
print(f"Листы: {wb.sheetnames}")
ws=wb[wb.sheetnames[0]]
print(f"{ws.max_row}×{ws.max_column}\n")

print("="*112)
for r in range(1, min(ws.max_row+1, 90)):
    vals=[]
    for c in range(1, min(ws.max_column+1, 12)):
        v=ws.cell(r,c).value
        if v is None: continue
        s=str(v).replace("\n"," ")
        if isinstance(v,float): s=f"{v:,.4f}"
        vals.append(s[:44])
    if vals:
        print(f"r{r:>3}| " + " | ".join(vals)[:210])
