# -*- coding: utf-8 -*-
"""Итоговые суммы смет 8.1.2 — сравнение с нашим этапом 8.1.1."""
import glob, os, re, sys
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D

D_ = r"C:\Users\Nikita-ASGARD\Downloads\_smeti_812"
files = sorted(glob.glob(os.path.join(D_, "*.xls")))
print("смет:", len(files))

# .xls бинарный — читаем как текст cp1251 и ищем итоги
def totals(p):
    raw = open(p, "rb").read()
    t = raw.decode("cp1251", "ignore")
    # ищем "Всего по смете" и числа рядом
    out = {}
    for kw in ("Всего по смете", "Итого по смете", "Сметная стоимость", "Всего"):
        i = t.find(kw)
        if i > 0:
            seg = t[i:i + 400]
            nums = re.findall(r"\d[\d  ]{3,},\d{2}", seg)
            if nums:
                out[kw] = nums[:3]
    return out

print("\n" + "=" * 106)
print("ФАЙЛЫ СМЕТ 8.1.2")
print("=" * 106)
for f in files:
    print(f"  {os.path.basename(f)}")
