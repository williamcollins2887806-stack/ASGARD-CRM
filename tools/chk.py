# -*- coding: utf-8 -*-
"""Проверка арифметики листа 3 и итогов файла."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
F = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\20_ГВР_сезоны_и_деньги.xlsx"
wb = load_workbook(F, data_only=True)

ws = wb["3. Деньги по участкам"]
print("="*100)
print("ЛИСТ 3: акты")
print("="*100)
sum_d = 0; sum_m = 0; nacts = 0
for r in range(1, ws.max_row+1):
    a = ws.cell(r,1).value
    b = ws.cell(r,2).value
    d = ws.cell(r,4).value
    m = ws.cell(r,6).value
    if isinstance(d,(int,float)) and isinstance(m,(int,float)):
        sum_d += d; sum_m += m; nacts += 1
        print(f"  {str(a)[:34]:<34} {b:<12} {d:>8,.1f} {m:>8,.1f}")
print("-"*100)
print(f"  СТРОК С ЧИСЛАМИ: {nacts}")
print(f"  СУММА 'Сумма, млн':   {sum_d:,.1f}   (в файле заявлено 627,0)")
print(f"  СУММА 'Деньги, млн':  {sum_m:,.1f}   (в файле заявлено 694,3)")

print("\n" + "="*100)
print("ЛИСТ 4: итоги")
print("="*100)
ws4 = wb["4. Итог маржи"]
for r in range(1, ws4.max_row+1):
    vals = [ws4.cell(r,c).value for c in range(1,5)]
    if any(v is not None for v in vals):
        print(f"  r{r:>2}| " + " | ".join(str(v)[:40] if v is not None else "" for v in vals))
