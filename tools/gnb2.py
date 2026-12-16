# -*- coding: utf-8 -*-
"""Сметы ГНБ: состав работ, трубы, объёмы по каждому переходу."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

docs=[]
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    props = inner.read("Properties.txt").decode("cp1251","ignore")
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    mt = re.search(r"Total=([\d.]+)", props)
    docs.append((n, float(mt.group(1)) if mt else 0.0, data))

pat = re.compile(r'<Itog Caption="Всего по позиции"([^/>]*)/?>')

# группируем по главе ГНБ
gnb = collections.defaultdict(list)
for n,t,d in docs:
    parts = re.split(r'(?=<Chapter Caption=")', d)
    for p in parts[1:]:
        mc = re.match(r'<Chapter Caption="([^"]*)"', p)
        if not mc: continue
        cap=mc.group(1).strip()
        if "ГНБ" not in cap and "отходов бурения" not in cap: continue
        for m in re.finditer(r'<Position Caption="([^"]{4,200})"([^>]*)>', p):
            nm=m.group(1); attrs=m.group(2)
            q=re.search(r'Quantity="([\d\.,]+)"',attrs)
            un=re.search(r'Units="([^"]*)"',attrs)
            body=p[m.end():m.end()+1200]
            pz=re.search(r'<Itog Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"',body)
            if not pz: continue
            amt=float(pz.group(1).replace(",","."))
            gnb[cap].append((nm, float(q.group(1).replace(",",".")) if q else 0,
                             un.group(1) if un else "", amt))

print("="*112)
print(f"ГЛАВЫ ГНБ: {len(gnb)}")
print("="*112)
for cap in sorted(gnb):
    items=gnb[cap]
    tot=sum(i[3] for i in items)
    print(f"\n{'#'*108}")
    print(f"# {cap}   → {tot:,.0f} ₽ ({tot/1e6:,.2f} млн), позиций: {len(items)}")
    print("#"*108)
    for nm,q,un,amt in items:
        if amt < 1000: continue
        print(f"   {nm[:92]:<92} {q:>10,.2f} {un:<7} {amt:>14,.0f}")
