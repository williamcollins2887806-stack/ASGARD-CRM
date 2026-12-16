# -*- coding: utf-8 -*-
"""ГНБ: ключевые позиции по каждому переходу — длина, трубы, диаметр."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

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
        for m in re.finditer(r'<Position Caption="([^"]{4,260})"([^>]*)>', p):
            nm=m.group(1); attrs=m.group(2)
            q=re.search(r'Quantity="([^"]*)"',attrs)
            un=re.search(r'Units="([^"]*)"',attrs)
            body=p[m.end():m.end()+1600]
            pz=re.search(r'<Itog Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"',body)
            if not pz: continue
            qt=q.group(1) if q else ""
            amt=float(pz.group(1).replace(",","."))
            items.append((nm, qt, un.group(1) if un else "", amt))
        if cap not in best or len(items)>len(best[cap][0]):
            best[cap]=(items,n)

for cap in sorted(best):
    items,_=best[cap]
    if not items: continue
    tot=sum(i[3] for i in items)
    print(f"\n{'='*112}")
    print(f"### {cap}   —   {tot/1e6:,.2f} млн   ({len(items)} поз.)")
    print(f"{'='*112}")
    for nm,qt,un,amt in sorted(items,key=lambda x:-x[3])[:14]:
        print(f"  {nm[:98]:<98} {qt[:14]:>14} {un:<7} {amt:>12,.0f}")
