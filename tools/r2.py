# -*- coding: utf-8 -*-
"""ПРАВИЛЬНЫЙ расчёт: длина перехода = СУММА двух позиций (основная + резервная труба)."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

INV2KLS = {"088644":"КЛС1","088645":"КЛС6","088647":"КЛС10","088649":"КЛС3",
           "088666":"КЛС20","088669":"КЛС50","088670":"КЛС54",
           "088651":"КЛС11","088652":"КЛС12"}

def evalq(s):
    """ОКР(730/2; 7) -> 365 ; ОКР(425; 7) -> 425"""
    if not s: return None
    m=re.search(r"ОКР\(\s*([\d\.,]+)\s*(?:/\s*([\d\.,]+))?", s)
    if not m:
        m=re.match(r"^\s*=?\s*([\d\.,]+)", s)
        return float(m.group(1).replace(",",".")) if m else None
    a=float(m.group(1).replace(",","."))
    b=float(m.group(2).replace(",",".")) if m.group(2) else 1.0
    return a/b

rows=[]  # (КЛС, переход, длина_перехода, труба_м, сумма)
for n in cand:
    inv=re.search(r"№(\d{6})", n)
    kls=INV2KLS.get(inv.group(1), n.split("/")[-1][:16])
    inner=zipfile.ZipFile(io.BytesIO(z.read(n)))
    data=inner.read("Data.xml").decode("cp1251","ignore")
    for m in re.finditer(r'<Chapter Caption="(Работы ГНБ[^"]*)"[^>]*>', data):
        cap=m.group(1)
        end=data.find('</Chapter>', m.end())
        body=data[m.end():end if end>0 else len(data)]
        tot=sum(float(x.replace(",",".")) for x in re.findall(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', body))
        if tot < 1e6: continue
        # все позиции "Устройство закрытого подземного перехода"
        L=0.0; npos=0; cab=0.0
        for pm in re.finditer(r'<Position Caption="(Устройство закрытого подземного перехода[^"]*)"([^>]*)>', body):
            q=re.search(r'Quantity="([^"]*)"', pm.group(2))
            v=evalq(q.group(1) if q else "")
            if v: L+=v; npos+=1
        for pm in re.finditer(r'<Position Caption="(Прокладка кабеля в пластмассовой трубке[^"]*)"([^>]*)>', body):
            q=re.search(r'Quantity="([^"]*)"', pm.group(2))
            v=evalq(q.group(1) if q else "")
            if v: cab+=v*1000  # км -> м
        rows.append((kls, cap, L, npos, cab, tot))

print("="*112)
print("ПРАВИЛЬНЫЙ РАСЧЁТ ДЛИН ПЕРЕХОДОВ")
print("="*112)
print(f"{'КЛС':<8}{'Переход':<30}{'Длина, м':>10}{'поз.':>6}{'кабель, м':>11}{'млн':>9}")
print("-"*112)
TOT=0; TCAB=0; TS=0
for k,cap,L,np_,cab,t in sorted(rows, key=lambda x:(x[0],x[1])):
    print(f"{k:<8}{cap.replace('Работы ГНБ ','пер.'):<30}{L:>10,.0f}{np_:>6}{cab:>11,.0f}{t/1e6:>9,.2f}")
    TOT+=L; TCAB+=cab; TS+=t
print("-"*112)
print(f"{'ИТОГО':<38}{TOT:>10,.0f}{'':>6}{TCAB:>11,.0f}{TS/1e6:>9,.2f}")

print(f"\n  Переходов: {len(rows)}")
print(f"  Суммарная длина: {TOT:,.0f} м = {TOT/1000:,.2f} км")
print(f"  Кабель (обе позиции суммарно): {TCAB:,.0f} м")
print(f"\n  ПОС табл. 2.6: 16 технологических площадок")
print(f"  Смет: {len(rows)} глав ГНБ")
