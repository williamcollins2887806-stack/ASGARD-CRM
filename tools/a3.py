# -*- coding: utf-8 -*-
"""Численность по ПОС + ФОТ Игоря."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")

print("#"*104)
print("# ЧИСЛЕННОСТЬ РАБОТАЮЩИХ")
print("#"*104)
for kw in ["численность работающих", "численность персонала", "число работающих",
           "работающих, чел", "таблица 15.2", "вагон домов"]:
    hits=[]
    for i,p in enumerate(d):
        t=p.get_text().replace("\n"," ")
        for m in re.finditer(kw,t,re.I):
            hits.append((i+1,t[max(0,m.start()-250):m.start()+900]))
    if hits:
        print("\n"+"="*100)
        print(f"«{kw}» — {len(hits)}")
        print("="*100)
        for pg,f in hits[:2]:
            print(f"\n[стр.{pg}] {f[:950]}")

print("\n"+"#"*104)
print("# ФОТ ИЗ КАЛЬКУЛЯЦИИ ИГОРЯ")
print("#"*104)
from openpyxl import load_workbook
for fn in [r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\01_Калькуляция_Игоря_С_субподрядом.xlsx",
           r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\02_Калькуляция_Игоря_БЕЗ_субподряда.xlsx"]:
    try:
        wb=load_workbook(fn,data_only=True)
        print(f"\n{fn.split(chr(92))[-1]}")
        for sh in wb.sheetnames:
            ws=wb[sh]
            print(f"  Лист «{sh}»: {ws.max_row}×{ws.max_column}")
            for r in range(1,min(ws.max_row+1,60)):
                vals=[]
                for c in range(1,min(ws.max_column+1,8)):
                    v=ws.cell(r,c).value
                    if v is not None: vals.append(f"{v}"[:38])
                if vals:
                    line=" | ".join(vals)
                    if any(k in line.lower() for k in ["фот","зарплат","персонал","чел","налог","страхов"]):
                        print(f"    r{r}: {line[:150]}")
    except Exception as e:
        print(f"  ОШИБКА {fn}: {e}")
