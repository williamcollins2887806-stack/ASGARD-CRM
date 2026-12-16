# -*- coding: utf-8 -*-
"""Точные длины переходов ГНБ + КЛС + стоимость."""
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

# карта КЛС по инв. номеру
KLS_MAP = {
 "088644":"КЛС1","088645":"КЛС6","088647":"КЛС10","088649":"КЛС3",
 "088651":"КЛС11","088652":"КЛС12","088666":"КЛС20","088669":"КЛС50","088670":"КЛС54",
}

def parse_q(s):
    """ОКР(730/2; 7) -> 365 : ОКР(N/D) -> N/D, ОКР(N) -> N"""
    if not s: return None
    m=re.search(r"ОКР\(\s*([\d\.,]+)\s*(?:/\s*([\d\.,]+))?\s*[;,]", s)
    if not m:
        m=re.match(r"^\s*([\d\.,]+)", s)
        if m: return float(m.group(1).replace(",","."))
        return None
    a=float(m.group(1).replace(",","."))
    b=float(m.group(2).replace(",",".")) if m.group(2) else 1.0
    return a/b

rows=[]
for n in cand:
    inv=re.search(r"№(\d{6})", n)
    klc=KLS_MAP.get(inv.group(1), f"файл {n.split('/')[-1][:12]}")
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    for m in re.finditer(r'<Chapter Caption="(Работы ГНБ[^"]*)"[^>]*>', data):
        cap=m.group(1)
        end=data.find('</Chapter>', m.end())
        body=data[m.end():end if end>0 else len(data)]
        tot=sum(float(x.replace(",",".")) for x in re.findall(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', body))
        if tot < 1e6: continue
        # главная позиция "Устройство закрытого подземного перехода"
        L=None
        for pm in re.finditer(r'<Position Caption="(Устройство закрытого подземного перехода[^"]*)"([^>]*)>', body):
            q=re.search(r'Quantity="([^"]*)"', pm.group(2))
            v=parse_q(q.group(1) if q else "")
            if v and (L is None or v>L): L=v
        rows.append((klc, cap, L, tot))

print("="*104)
print("ПЕРЕХОДЫ ГНБ ПО СМЕТАМ")
print("="*104)
print(f"{'КЛС':<10}{'Переход':<38}{'Длина, м':>10}{'Сумма, млн':>13}")
print("-"*104)
totL=0; totS=0
for k,cap,L,t in sorted(rows, key=lambda x:(x[0],x[1])):
    ls=f"{L:,.0f}" if L else "?"
    print(f"{k:<10}{cap.replace('Работы ГНБ ','переход '):<38}{ls:>10}{t/1e6:>13,.2f}")
    if L: totL+=L
    totS+=t
print("-"*104)
print(f"{'':<48}{totL:>10,.0f}{totS/1e6:>13,.2f}")

print(f"\n  Переходов: {len(rows)}")
print(f"  Суммарная длина: {totL:,.0f} м ({totL/1000:,.2f} км)")
print(f"\n  ПОС табл. 2.6: технологических площадок 16")
print(f"  Если 2 площадки на переход → 8 переходов")
print(f"  Расхождение с сметами: {len(rows)} vs 8")
