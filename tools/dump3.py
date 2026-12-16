# -*- coding: utf-8 -*-
"""Ручная проверка листа 3 и 4 — печатаю всё как есть."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
F=r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\20_ГВР_сезоны_и_деньги.xlsx"
wb=load_workbook(F, data_only=True)
ws=wb["3. Деньги по участкам"]
print("="*104); print("ЛИСТ 3 ВСЁ СОДЕРЖИМОЕ"); print("="*104)
for r in range(1, ws.max_row+1):
    vals=[]
    for c in range(1,7):
        v=ws.cell(r,c).value
        vals.append("" if v is None else str(v)[:30])
    if any(vals):
        print(f"r{r:>2}| {' | '.join(vals)}")
