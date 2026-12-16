# -*- coding: utf-8 -*-
"""Позиции ГНБ: работы, трубы, объёмы, длины протяжки."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

# собираем ВСЕ позиции внутри глав ГНБ (по одному разу на главу — берём из файла, где глава наиболее полная)
best={}
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    parts = re.split(r'(?=<Chapter Caption=")', data)
    for p in parts[1:]:
        mc = re.match(r'<Chapter Caption="([^"]*)"', p)
        if not mc: continue
        cap=mc.group(1).strip()
        if "ГНБ" not in cap: continue
        items=[]
        for m in re.finditer(r'<Position Caption="([^"]{4,230})"([^>]*)>', p):
            nm=m.group(1); attrs=m.group(2)
            q=re.search(r'Quantity="([\d\.,]+)"',attrs)
            un=re.search(r'Units="([^"]*)"',attrs)
            body=p[m.end():m.end()+1500]
            pz=re.search(r'<Itog Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"',body)
            if not pz: continue
            items.append((nm, float(q.group(1).replace(",",".")) if q else 0.0,
                          un.group(1) if un else "", float(pz.group(1).replace(",","."))))
        if cap not in best or len(items)>len(best[cap][0]):
            best[cap]=(items,n)

for cap in sorted(best):
    items,src=best[cap]
    tot=sum(i[3] for i in items)
    print(f"\n{'='*110}")
    print(f"### {cap}   ({tot/1e6:,.2f} млн, {len(items)} позиций)")
    print(f"{'='*110}")
    for nm,q,un,amt in sorted(items,key=lambda x:-x[3]):
        print(f"  {nm[:104]:<104} {q:>11,.2f} {un:<7} {amt:>13,.0f}")
