# -*- coding: utf-8 -*-
"""Проверка итогового ФКП перед подачей."""
from __future__ import annotations

from decimal import Decimal as D

import openpyxl

PATH = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\1415_fkp\out\1415_Форма_8_ФКП_ФИНАЛ.xlsx"
wb = openpyxl.load_workbook(PATH, data_only=True)
wbf = openpyxl.load_workbook(PATH, data_only=False)

print("Листы:", wb.sheetnames)

main = wb["Арктическая - бур. манифольд"]
print("\nГЛАВНЫЙ ЛИСТ:")
for r in range(12, 25):
    if main.cell(r, 2).value:
        print(f"  {main.cell(r,2).value:14} {str(main.cell(r,3).value)[:55]:55} qty={main.cell(r,5).value} F={main.cell(r,6).value} G={main.cell(r,7).value}")
print("  Опционы:")
for r in range(25, 30):
    print(f"  {str(main.cell(r,8).value)[:60]:60} qty={main.cell(r,10).value} K={main.cell(r,11).value} L={main.cell(r,12).value}")
print("M31 (без НДС) =", main["M31"].value)
print("M32 (НДС)     =", main["M32"].value)
print("M33 (с НДС)   =", main["M33"].value)
print("B43:", main["B43"].value)
print("B45:", main["B45"].value)

print("\nПРИЛОЖЕНИЯ:")
names = [n for n in wb.sheetnames if n.startswith("Прил.") and n != "Прил.А Расчет использ. обор."]
for n in names:
    ws = wb[n]
    small = n in ("Прил. 3", "Прил. 7")
    if small:
        print(f"  {n:9} D13={ws['D13'].value} D15={ws['D15'].value} D16={ws['D16'].value} D18={ws['D18'].value} D20={ws['D20'].value} D21={ws['D21'].value}")
    else:
        print(f"  {n:9} D13={ws['D13'].value} D15={ws['D15'].value} D16={ws['D16'].value} D17={ws['D17'].value} D18={ws['D18'].value} D20={ws['D20'].value} D22={ws['D22'].value} D23={ws['D23'].value}")

# Проверка: нет ли пустых обязательных ячеек в разделах
print("\nПРОВЕРКА ЗАПОЛНЕННОСТИ (ФОТ, материалы):")
issues = []
for n in names:
    ws = wbf[n]
    small = n in ("Прил. 3", "Прил. 7")
    # ищем строки данных раздела 1
    start = 32 if small else 34
    cnt = 0
    for r in range(start, start + 5):
        if ws.cell(r, 2).value and isinstance(ws.cell(r, 3).value, (int, float)):
            cnt += 1
    if cnt == 0:
        issues.append(f"{n}: нет строк ФОТ")
    # пустые строки материалов
    if not small:
        mcnt = 0
        for r in (44, 45):
            if ws.cell(r, 2).value and isinstance(ws.cell(r, 4).value, (int, float)):
                mcnt += 1
        print(f"  {n:9} labor_rows={cnt} mat_rows={mcnt}")
    else:
        print(f"  {n:9} labor_rows={cnt}")
print("\nISSUES:", issues or "нет")

# Проверка опциона
opt = sum(D(str(main.cell(r, 12).value or 0)) for r in range(25, 30))
print("Опцион сумма =", opt, "(ожидается 1 556 000)")
# Проверка НМЦК
print("НМЦК без НДС = 22 545 059,58; наша =", main["M31"].value, "; дельта =", D("22545059.58") - D(str(main["M31"].value)))
