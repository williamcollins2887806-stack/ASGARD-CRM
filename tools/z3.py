# -*- coding: utf-8 -*-
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
F = r"C:\Users\Nikita-ASGARD\Downloads\_zak\Извещение. ЭТП ГПБ.doc"
raw = open(F, "rb").read()
s = raw.decode("utf-16-le", "ignore")
print(f"len={len(s)}")
# найдём кириллицу
cyr = [ch for ch in s if "\u0400" <= ch <= "\u04FF"]
print(f"кириллических символов: {len(cyr)}")
i = s.find("аванс")
print(f"первое 'аванс' на позиции: {i}")
print("\n--- первые 3000 символов ---")
print(repr(s[:3000])[:3200])
