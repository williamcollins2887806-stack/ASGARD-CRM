# -*- coding: utf-8 -*-
"""Сметы ГНБ: пофайлово — какой переход, какие работы, длины."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

rows=[]
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    props = inner.read("Properties.txt").decode("cp1251","ignore")
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    mt = re.search(r"Total=([\d.]+)", props)
    total = float(mt.group(1)) if mt else 0.0
    caps=[m.group(1).strip() for m in re.finditer(r'<Chapter Caption="([^"]*)"', data)]
    if not any("ГНБ" in c for c in caps): continue
    # позиции
    items=[]
    for m in re.finditer(r'<Position Caption="([^"]{4,220})"([^>]*)>', data):
        nm=m.group(1); attrs=m.group(2)
        q=re.search(r'Quantity="([\d\.,]+)"',attrs)
        un=re.search(r'Units="([^"]*)"',attrs)
        body=data[m.end():m.end()+1400]
        pz=re.search(r'<Itog Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"',body)
        if not pz: continue
        items.append((nm, float(q.group(1).replace(",",".")) if q else 0,
                      un.group(1) if un else "", float(pz.group(1).replace(",","."))))
    rows.append((n,total,caps,items))

print(f"Смет с ГНБ: {len(rows)}")
print("="*112)
for n,t,caps,items in sorted(rows, key=lambda x:-x[1]):
    fn=n.split("/")[-1]
    print(f"\n{'#'*108}")
    print(f"# {fn[:70]}")
    print(f"# {t:,.0f} ₽ ({t/1e6:,.2f} млн) · главы: {', '.join(c[:40] for c in caps)}")
    print("#"*108)
    for nm,q,un,amt in items:
        if amt<5000: continue
        print(f"   {nm[:100]:<100} {q:>10,.2f} {un:<6} {amt:>13,.0f}")
