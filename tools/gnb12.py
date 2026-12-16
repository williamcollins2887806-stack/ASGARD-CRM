# -*- coding: utf-8 -*-
"""Точные заголовки главных позиций ГНБ + трубы + ресурсы."""
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    for m in re.finditer(r'<Chapter Caption="(Работы ГНБ на переходе №1)"[^>]*>', data):
        end=data.find('</Chapter>', m.end())
        body=data[m.end():end if end>0 else len(data)]
        tot=sum(float(x.replace(",",".")) for x in re.findall(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', body))
        if tot < 5e6: continue
        print("="*112)
        print(f"ФАЙЛ {n.split('/')[-1]}  —  переход №1  —  {tot/1e6:,.2f} млн")
        print("="*112)
        for pm in re.finditer(r'<Position Caption="([^"]{10,400})"([^>]*)>', body):
            q=re.search(r'Quantity="([^"]*)"', pm.group(2))
            un=re.search(r'Units="([^"]*)"', pm.group(2))
            seg=body[pm.end():pm.end()+2500]
            pz=re.search(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', seg)
            amt=float(pz.group(1).replace(",",".")) if pz else 0
            print(f"\n  ▸ {pm.group(1)}")
            print(f"    кол-во: {q.group(1) if q else '?'} {un.group(1) if un else ''}   сумма: {amt:,.0f}")
            # ресурсы
            for rm in re.finditer(r'<Mch Caption="([^"]{5,110})"[^>]*Quantity="([^"]*)"', seg):
                print(f"      маш: {rm.group(1)[:66]:<66} {rm.group(2)}")
        break
    else:
        continue
    break
