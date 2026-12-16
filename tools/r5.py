# -*- coding: utf-8 -*-
"""Все сметы Excel: позиции ГНБ с точными количествами."""
import sys, glob, re, os, warnings
warnings.filterwarnings("ignore")
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

D=r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы\смр\ексель"
files=sorted(glob.glob(D+r"\*.xlsx"))

def num(v):
    if isinstance(v,(int,float)): return float(v)
    if isinstance(v,str):
        m=re.match(r"^\s*=?\s*([\d\.,]+)", v)
        if m: return float(m.group(1).replace(",","."))
    return None

res=[]
for f in files:
    wb=load_workbook(f, data_only=True)
    ws=wb[wb.sheetnames[0]]
    # шапка
    name=None; total=None; kls=None
    for r in range(1, 40):
        for c in range(1,8):
            v=ws.cell(r,c).value
            if isinstance(v,str):
                if "КАБЕЛЬНЫЕ ЛИНИИ СВЯЗИ" in v or "КЛС" in v: kls=kls or v[:90]
                if v.strip().startswith("Сметная стоимость"): name=v
    # ищем главы ГНБ
    sec=None
    for r in range(1, ws.max_row+1):
        a=ws.cell(r,1).value; d_=ws.cell(r,3).value
        s3=str(ws.cell(r,3).value or "")
        # заголовок раздела
        for c in range(1,6):
            v=ws.cell(r,c).value
            if isinstance(v,str) and v.strip().startswith("Раздел"):
                sec=v.strip()
        if sec and "ГНБ" in sec:
            s3=str(ws.cell(r,3).value or "")
            if "Устройство закрытого подземного перехода" in s3 or "Устройство закрытого" in s3:
                q=num(ws.cell(r,5).value)
                un=str(ws.cell(r,4).value or "")
                res.append((os.path.basename(f).split(" ")[1] if " " in os.path.basename(f) else "?",
                            sec, s3[:150], q, un))
print(f"Позиций ГНБ найдено: {len(res)}\n")
print("="*120)
for k,sec,txt,q,un in res:
    print(f"  {k:<10} Q={q if q is not None else '?':>8} {un:<10} | {sec[:44]}")
    print(f"             {txt[:116]}")
