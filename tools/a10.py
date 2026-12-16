# -*- coding: utf-8 -*-
import zipfile, io, re, sys
sys.stdout.reconfigure(encoding="utf-8")
Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]
n = cand[0]
inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
d = inner.read("Data.xml").decode("cp1251","ignore")
i = d.find("<Chapters>")
print(d[i:i+5000])
