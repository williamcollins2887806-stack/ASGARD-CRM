# -*- coding: utf-8 -*-
"""Точный разбор по позициям (не по главам) — без двойного счёта."""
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

# суммируем ТОЛЬКО по позициям, помечая главу
rows=[]
for n,t,d in docs:
    # идём по документу, отслеживая текущую главу
    cur="?"
    for m in re.finditer(r'<Chapter Caption="([^"]*)"|<Position Caption="([^"]*)"([^>]*)>', d):
        if m.group(1) is not None:
            cur=m.group(1).strip()
        else:
            cap=m.group(2); attrs=m.group(3)
            body=d[m.end():m.end()+1500]
            pz=re.search(r'TotalWithNP[^>]*TotalCurr="([\d,\.]+)"',body)
            if not pz:
                pz=re.search(r'TotalCurr="([\d,\.]+)"',body)
            amt=float(pz.group(1).replace(",",".")) if pz else 0.0
            q=re.search(r'Quantity="([\d\.,]+)"',attrs)
            rows.append((cur,cap,float(q.group(1).replace(",",".")) if q else 0.0,amt))

print(f"Всего позиций: {len(rows)}")
print(f"Сумма позиций: {sum(r[3] for r in rows)/1e6:,.2f} млн")
print(f"Сумма смет:    {sum(d[1] for d in docs)/1e6:,.2f} млн")

# группировка по главе
g=collections.Counter()
for cur,cap,q,amt in rows: g[cur]+=amt
print("\n"+"="*108)
print("ПО ГЛАВАМ")
print("="*108)
for c,v in g.most_common(40):
    print(f"  {v/1e6:>9,.2f} млн | {c[:74]}")
print(f"  {'-'*9}")
print(f"  {sum(g.values())/1e6:>9,.2f} млн | ИТОГО")

# ГНБ отдельно
gnb=sum(v for c,v in g.items() if "ГНБ" in c)
tr=sum(v for c,v in g.items() if "по трассе" in c and "переход" not in c)
print(f"\n  ГНБ всего:            {gnb/1e6:>8,.2f} млн")
print(f"  Трасса (основная):    {tr/1e6:>8,.2f} млн")
