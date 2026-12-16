# -*- coding: utf-8 -*-
"""Разбор GSFX (ГрандСмета) — извлекаем Properties и Data.xml."""
import zipfile, sys, io, os, re
sys.stdout.reconfigure(encoding="utf-8")

p = sys.argv[1]
z = zipfile.ZipFile(p)
print("Файлы внутри:", z.namelist())
props = z.read("Properties.txt")
for enc in ("cp1251", "utf-8"):
    try:
        t = props.decode(enc)
        print(f"\n--- Properties.txt ({enc}) ---")
        print(t[:2000])
        break
    except Exception as e:
        print(enc, "fail", e)

data = z.read("Data.xml")
print(f"\nData.xml размер: {len(data)}")
for enc in ("utf-8-sig", "cp1251", "utf-16"):
    try:
        t = data.decode(enc)
        print(f"декодировано как {enc}, длина {len(t)}")
        print(t[:1500])
        break
    except Exception as e:
        print(enc, "fail")
