# -*- coding: utf-8 -*-
"""ФКП: главы и суммы — что за 1,637 млрд."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\ФКП Этап 8.1.1.xlsx"
wb=load_workbook(F, data_only=True)
ws=wb["ФКП"]

print("="*104)
print("ФКП — СТРОКИ С СУММАМИ")
print("="*104)
tot=0
for r in range(17, ws.max_row+1):
    a=ws.cell(r,1).value
    d=ws.cell(r,4).value
    smr=ws.cell(r,6).value
    proch=ws.cell(r,7).value
    vsego=ws.cell(r,8).value
    if d is None and vsego is None: continue
    nm=str(d).replace("\n"," ")[:66] if d else ""
    def f(x):
        return f"{x:,.0f}" if isinstance(x,(int,float)) else ""
    if isinstance(vsego,(int,float)) and vsego:
        tot+=vsego
        print(f"r{r:>3}| {str(a)[:9]:<9} {nm:<66} СМР {f(smr):>13} Проч {f(proch):>13} Всего {f(vsego):>14}")
    elif nm and len(nm)>10:
        print(f"r{r:>3}| {str(a)[:9]:<9} {nm}")

print(f"\n  Сумма «Всего» по строкам: {tot:,.0f} ₽ = {tot/1e6:,.1f} млн")
print(f"  НМЦ закупки: 1 637 565 895 ₽ = 1 637,6 млн")
