# -*- coding: utf-8 -*-
"""ГНБ: длины протаскивания и диаметры труб по каждому переходу."""
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

# берём самые "полные" файлы (не .02 млн)
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    for m in re.finditer(r'<Chapter Caption="(Работы ГНБ[^"]*)"[^>]*>', data):
        cap=m.group(1)
        end=data.find('</Chapter>', m.end())
        body=data[m.end():end if end>0 else len(data)]
        tot=sum(float(x.replace(",",".")) for x in re.findall(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', body))
        if tot < 1e6: continue   # пропускаем мелкие дубли
        print(f"\n{'='*110}")
        print(f"### {cap}   —   {tot/1e6:,.2f} млн")
        print(f"{'='*110}")
        # ищем "Устройство закрытого подземного перехода методом ГНБ" — главная позиция
        for pm in re.finditer(r'<Position Caption="(Устройство закрытого подземного перехода[^"]*)"([^>]*)>', body):
            attrs=pm.group(2)
            q=re.search(r'Quantity="([^"]*)"', attrs)
            un=re.search(r'Units="([^"]*)"', attrs)
            seg=body[pm.end():pm.end()+3000]
            pz=re.search(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', seg)
            amt=float(pz.group(1).replace(",",".")) if pz else 0
            print(f"  ГЛАВНАЯ: {pm.group(1)[:120]}")
            print(f"    Кол-во: {q.group(1) if q else '?'} {un.group(1) if un else ''}   Сумма: {amt:,.0f}")
        # трубы
        for pm in re.finditer(r'<Position Caption="([^"]*(?:труб|Труба|ПЭ|полиэтилен|футляр)[^"]*)"([^>]*)>', body, re.I):
            attrs=pm.group(2)
            q=re.search(r'Quantity="([^"]*)"', attrs)
            un=re.search(r'Units="([^"]*)"', attrs)
            seg=body[pm.end():pm.end()+1600]
            pz=re.search(r'Caption="Всего по позиции"[^>]*TotalCurr="([\d,\.]+)"', seg)
            amt=float(pz.group(1).replace(",",".")) if pz else 0
            if amt<1000: continue
            print(f"  ТРУБА: {pm.group(1)[:100]:<100} {str(q.group(1) if q else '')[:12]:>12} {un.group(1) if un else '':<6} {amt:>11,.0f}")
