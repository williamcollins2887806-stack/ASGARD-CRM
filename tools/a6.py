# -*- coding: utf-8 -*-
"""Что реально в сметах Газпрома."""
import zipfile, re, sys
sys.stdout.reconfigure(encoding="utf-8")
Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
names = z.namelist()
print(f"Всего {len(names)}")
for n in names[:12]: print(f"  {n}")

# берём первый крупный xml
cand = [n for n in names if n.lower().endswith((".xml",".gsfx"))]
print(f"\nXML: {len(cand)}")
if cand:
    n = cand[0]
    raw = z.read(n).decode("utf-8","ignore")
    print(f"{n} — {len(raw)} символов")
    txt = re.sub(r"<[^>]+>", "|", raw)
    txt = re.sub(r"\|+","|",txt)
    txt = re.sub(r"\s+"," ",txt)
    print(txt[:3000])
