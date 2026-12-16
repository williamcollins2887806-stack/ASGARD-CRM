# -*- coding: utf-8 -*-
"""Структура главы ГНБ — что внутри."""
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    i=data.find('Работы ГНБ на переходе №1')
    if i<0: continue
    # найдём начало Chapter
    j=data.rfind('<Chapter ', 0, i)
    print(f"Файл: {n.split('/')[-1]}")
    print("="*100)
    print(data[j:j+4000])
    break
