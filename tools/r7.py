# -*- coding: utf-8 -*-
"""Все переходы ГНБ: длина из колонки 8 (м), точные данные."""
import sys, glob, re, os, warnings
warnings.filterwarnings("ignore")
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

D=r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы\смр\ексель"
files=sorted(glob.glob(D+r"\*.xlsx"))

def num(v):
    if isinstance(v,(int,float)): return float(v)
    if isinstance(v,str):
        m=re.search(r"([\d]+[.,]?[\d]*)", v)
        if m: return float(m.group(1).replace(",","."))
    return None

rows=[]
for f in files:
    sm=f.split(" ")[1] if " " in os.path.basename(f) else "?"
    wb=load_workbook(f, data_only=True)
    ws=wb[wb.sheetnames[0]]
    total=ws.cell(16,2).value
    # название КЛС
    kls=""
    for r in range(12,15):
        v=ws.cell(r,1).value
        if isinstance(v,str) and "КЛС" in v: kls=v
    sec=None
    for r in range(1, ws.max_row+1):
        for c in range(1,6):
            v=ws.cell(r,c).value
            if isinstance(v,str) and v.strip().startswith("Раздел") and "ГНБ" in v: sec=v.strip()
        v3=ws.cell(r,3).value
        if isinstance(v3,str) and v3.strip().startswith("Устройство закрытого"):
            q=ws.cell(r,8).value
            un=ws.cell(r,6).value
            units=num(q)
            # описание: основная или резервная
            which="резервная" if "резервной" in v3 else ("основная" if "основной" in v3 else "обе")
            rows.append((sm, (kls or "")[:40], sec or "", units, str(un or ""), which, total))

print(f"Позиций ГНБ: {len(rows)}\n")
print("="*126)
print(f"{'Смета':<10}{'Раздел':<42}{'Q':>7}{'ед':<5}{'труба':<11}")
print("-"*126)
tot=0
for sm,kls,sec,q,un,wh,total in rows:
    qs=f"{q:,.0f}" if isinstance(q,(int,float)) else "?"
    print(f"{sm:<10}{sec.replace('Раздел ','р.'):<42}{qs:>7}{un:<5}{wh:<11}")
    if isinstance(q,(int,float)): tot+=q
print("-"*126)
print(f"{'СУММА':<52}{tot:>7,.0f}")

# уникальные разделы
secs=sorted(set((sm,sec) for sm,kls,sec,q,un,wh,t in rows))
print(f"\nУникальных разделов ГНБ: {len(secs)}")
for sm,sec in secs: print(f"  {sm:<10} {sec}")
