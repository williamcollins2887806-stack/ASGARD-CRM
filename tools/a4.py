# -*- coding: utf-8 -*-
"""ПОЛНАЯ калькуляция Игоря — все строки, ищу городок/проживание/питание."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

for fn in [r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\01_Калькуляция_Игоря_С_субподрядом.xlsx"]:
    wb=load_workbook(fn,data_only=True)
    print("="*118)
    print(fn.split("\\")[-1])
    print("="*118)
    for sh in wb.sheetnames:
        ws=wb[sh]
        print(f"\n{'#'*110}")
        print(f"ЛИСТ «{sh}»  {ws.max_row}×{ws.max_column}")
        print("#"*110)
        for r in range(1,ws.max_row+1):
            vals=[]
            for c in range(1,min(ws.max_column+1,14)):
                v=ws.cell(r,c).value
                if v is None: continue
                s=str(v).replace("\n"," ").strip()
                if not s: continue
                vals.append(s[:42])
            if vals:
                print(f"r{r:>2}| " + " | ".join(vals)[:230])
