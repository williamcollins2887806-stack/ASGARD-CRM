# -*- coding: utf-8 -*-
"""ГНБ: все позиции с сырыми формулами Quantity — разобраться в структуре."""
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    for m in re.finditer(r'<Chapter Caption="(Работы ГНБ[^"]*)"[^>]*>', data):
        cap=m.group(1)
        end=data.find('</Chapter>', m.end())
        body=data[m.end():end if end>0 else len(data)]
        tot=sum(float(x.replace(",",".")) for x in re.findall(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', body))
        if tot < 1e6: continue
        print(f"\n{'='*116}")
        print(f"# {cap}   ({tot/1e6:,.2f} млн)   файл {n.split('/')[-1]}")
        print('='*116)
        # ВСЕ позиции с Quantity как есть
        for pm in re.finditer(r'<Position Caption="([^"]{5,300})"([^>]*)>', body):
            attrs=pm.group(2)
            q=re.search(r'Quantity="([^"]*)"', attrs)
            un=re.search(r'Units="([^"]*)"', attrs)
            # Fx
            seg=body[pm.end():pm.end()+900]
            fx=re.search(r'<Quantity Fx="([^"]*)"', seg)
            print(f"  Q={str(q.group(1) if q else '')[:16]:<16} U={str(un.group(1) if un else ''):<10} Fx={str(fx.group(1) if fx else '')[:14]:<14} | {pm.group(1)[:130]}")
