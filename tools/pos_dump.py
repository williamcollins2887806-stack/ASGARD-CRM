# -*- coding: utf-8 -*-
"""Полная структура одной позиции кабеля — все атрибуты и вложенные элементы."""
import os, re, sys, zipfile
sys.stdout.reconfigure(encoding="utf-8")

D_ = r"C:\Users\Nikita-ASGARD\Downloads\Сметы_x\Сметы"
p = os.path.join(D_, "40091750 5-1-12Р Инв.№088647 0004.gsfx")
with zipfile.ZipFile(p) as z:
    t = z.read("Data.xml").decode("cp1251", "ignore")

i = t.find("С113-368634-С")
print("позиция кабеля — контекст 2500 символов:\n")
print(t[max(0, i - 900):i + 1600])
