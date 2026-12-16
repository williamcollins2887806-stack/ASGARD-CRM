# -*- coding: utf-8 -*-
"""Ищу кабель как материал во всех gsfx сметах + суммы по разделам."""
import glob, os, re, sys, zipfile
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D

D_ = r"C:\Users\Nikita-ASGARD\Downloads\Сметы_x\Сметы"
files = sorted(glob.glob(os.path.join(D_, "*.gsfx")))
print("всего смет:", len(files))

# ищем позиции с кабелем (не лента, не столбик)
CABLE_RE = re.compile(r"Кабель\s+(?:оптич|волок|ВОЛС|связи|бронир|ОК-)", re.I)
print("\n" + "=" * 108)
print("ПОИСК ПОЗИЦИЙ С КАБЕЛЕМ ВО ВСЕХ СМЕТАХ")
print("=" * 108)
for p in files:
    try:
        with zipfile.ZipFile(p) as z:
            t = z.read("Data.xml").decode("cp1251", "ignore")
    except Exception:
        continue
    hits = CABLE_RE.findall(t)
    if not hits:
        continue
    name = os.path.basename(p)
    # вытащим позиции
    print(f"\n{name}")
    for m in list(re.finditer(r'<Position Caption="([^"]{0,200})"[^>]*Number="(\d+)"[^>]*Code="([^"]*)"[^>]*Units="([^"]*)"', t))[:12]:
        cap, num, code, unit = m.group(1), m.group(2), m.group(3), m.group(4)
        if re.search(r"кабел", cap, re.I):
            # ищем стоимость рядом
            seg = t[m.start():m.start() + 900]
            prices = re.findall(r'(?:Price|Cost|Total)="([\d.,]+)"', seg)
            print(f"   [{num}] {cap[:110]}")
            print(f"        код {code} | ед. {unit} | цены {prices[:3]}")
