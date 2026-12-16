# -*- coding: utf-8 -*-
"""ГНБ: чистый разбор через поиск по всей главе."""
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

def chapters(data):
    out=[]
    for m in re.finditer(r'<Chapter Caption="([^"]*)"[^>]*>', data):
        start=m.end()
        # до следующего Chapter того же уровня — приблизительно до </Chapter>
        end=data.find('</Chapter>', start)
        if end<0: end=len(data)
        out.append((m.group(1).strip(), data[start:end]))
    return out

for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    chs = chapters(data)
    gnb=[c for c in chs if "ГНБ" in c[0]]
    if not gnb: continue
    print(f"\n{'#'*112}")
    print(f"# ФАЙЛ: {n.split('/')[-1]}")
    print("#"*112)
    for cap, body in gnb:
        # находим позиции
        pos=list(re.finditer(r'<Position Caption="([^"]{3,250})"([^>]*)>\s*', body))
        tot=sum(float(x.replace(",",".")) for x in re.findall(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', body))
        print(f"\n  ▸ {cap}  —  {tot/1e6:,.2f} млн, позиций {len(pos)}")
        for m in pos:
            nm=m.group(1); attrs=m.group(2)
            q=re.search(r'Quantity="([^"]*)"',attrs)
            un=re.search(r'Units="([^"]*)"',attrs)
            seg=body[m.end():m.end()+2000]
            pz=re.search(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', seg)
            amt=float(pz.group(1).replace(",",".")) if pz else 0.0
            if amt<1000: continue
            print(f"      {nm[:96]:<96} {str(q.group(1) if q else '')[:20]:>20} {un.group(1) if un else '':<6} {amt:>12,.0f}")
