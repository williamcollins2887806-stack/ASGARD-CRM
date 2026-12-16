# -*- coding: utf-8 -*-
"""Точный разбор: сумма глав по смете не должна превышать Total сметы."""
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

print("="*108)
print("ПРОВЕРКА: Total сметы vs сумма глав по одной смете")
print("="*108)
for n in cand[:3]:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    props = inner.read("Properties.txt").decode("cp1251","ignore")
    d = inner.read("Data.xml").decode("cp1251","ignore")
    mt = re.search(r"Total=([\d.]+)", props)
    tot = float(mt.group(1)) if mt else 0
    # TotalWithNP по позициям
    pos = [float(x.replace(",",".")) for x in re.findall(r'TotalWithNP[^>]*TotalCurr="([\d,\.]+)"', d)]
    # структура Chapters
    i1 = d.find("<Chapters>"); i2 = d.find("</Chapters>")
    block = d[i1:i2]
    ch = re.findall(r'<Chapter Caption="([^"]*)"', block)
    print(f"\n{n.split('/')[-1][:50]}")
    print(f"  Total сметы:            {tot:>14,.2f}")
    print(f"  Сумма позиций (w/ NP):  {sum(pos):>14,.2f}")
    print(f"  Глав: {len(ch)} → {[c[:38] for c in ch]}")
    # закрывающие Chapter — проверим вложенность
    opens = block.count("<Chapter ")
    closes = block.count("</Chapter>")
    print(f"  Открыто/закрыто Chapter: {opens}/{closes}")
