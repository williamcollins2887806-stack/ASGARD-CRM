# -*- coding: utf-8 -*-
"""Только итоги позиций: <Itog Caption="Всего по позиции" ... TotalCurr>."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

docs=[]
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    props = inner.read("Properties.txt").decode("cp1251","ignore")
    data = inner.read("Data.xml").decode("cp1251","ignore")
    mt = re.search(r"Total=([\d.]+)", props)
    docs.append((n, float(mt.group(1)) if mt else 0.0, data))

pat = re.compile(r'<Itog Caption="Всего по позиции"([^/>]*)/?>')
tot_pos=0.0; cnt=0
for n,t,d in docs:
    s=0.0
    for m in pat.finditer(d):
        a=re.search(r'TotalCurr="([\d,\.]+)"', m.group(1))
        if a:
            s+=float(a.group(1).replace(",",".")); cnt+=1
    tot_pos+=s

print(f"Позиций с итогом: {cnt}")
print(f"Сумма итогов позиций: {tot_pos/1e6:,.2f} млн")
print(f"Сумма смет (Total):   {sum(d[1] for d in docs)/1e6:,.2f} млн")

# теперь по главам аккуратно: разрезаем документ по <Chapter и берём позиции внутри
rows=[]
for n,t,d in docs:
    parts = re.split(r'(?=<Chapter Caption=")', d)
    for p in parts[1:]:
        mc = re.match(r'<Chapter Caption="([^"]*)"', p)
        if not mc: continue
        cap=mc.group(1).strip()
        s=0.0
        for m in pat.finditer(p):
            a=re.search(r'TotalCurr="([\d,\.]+)"', m.group(1))
            if a: s+=float(a.group(1).replace(",","."))
        rows.append((cap,s))

g=collections.Counter()
for c,v in rows: g[c]+=v
print("\n"+"="*108)
print("ПО ГЛАВАМ (только позиции)")
print("="*108)
for c,v in g.most_common(40):
    if v>0: print(f"  {v/1e6:>9,.2f} млн | {c[:72]}")
print(f"  {'-'*9}")
print(f"  {sum(g.values())/1e6:>9,.2f} млн")

gnb=sum(v for c,v in g.items() if "ГНБ" in c)
trass=sum(v for c,v in g.items() if "по трассе" in c and "переход" not in c)
mtr=sum(v for c,v in g.items() if "МТР" in c or "МАТЕРИАЛЫ" in c or "ОБОРУДОВАНИЕ" in c)
print(f"\n  ГНБ:              {gnb/1e6:>8,.2f} млн")
print(f"  Трасса основная:  {trass/1e6:>8,.2f} млн")
print(f"  МТР подрядчика:   {mtr/1e6:>8,.2f} млн")
