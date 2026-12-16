# -*- coding: utf-8 -*-
"""Сколько песка требует ПОС и сколько в сметах ГП."""
import fitz, glob, os, re, sys, zipfile
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D

print("=" * 100)
print("1. ПОС: ПЕСОК ДЛЯ ПОСТЕЛИ")
print("=" * 100)
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
for i, p in enumerate(d):
    t = p.get_text().replace("\n", " ")
    if re.search(r"потребност.{0,60}песк|песк.{0,40}потребн|объём песка|объем песка", t, re.I):
        print(f"\n[стр. {i+1}] {t[:600]}")

# ищем таблицу с песком в ПОС
print("\n" + "=" * 100)
print("2. ПОИСК КАРЬЕРОВ И ОБЪЁМОВ ПЕСКА")
print("=" * 100)
for i, p in enumerate(d):
    t = p.get_text()
    if re.search(r"карьер", t, re.I) and re.search(r"\d{3,}", t):
        tt = t.replace("\n", " ")
        m = re.search(r"[^.]{0,200}карьер[^.]{0,300}", tt, re.I)
        if m:
            print(f"\n[стр. {i+1}] {m.group(0)[:500]}")

print("\n" + "=" * 100)
print("3. СМЕТЫ ГАЗПРОМА: ПЕСОК")
print("=" * 100)
D_ = r"C:\Users\Nikita-ASGARD\Downloads\Сметы_x\Сметы"
found = []
for p in sorted(glob.glob(os.path.join(D_, "*.gsfx"))):
    try:
        with zipfile.ZipFile(p) as z:
            t = z.read("Data.xml").decode("cp1251", "ignore")
    except Exception:
        continue
    for m in re.finditer(r'<Position\s+Caption="([^"]{0,220})"[^>]*Units="([^"]*)"[^>]*'
                         r'Quantity="([\d.,]+)"[^>]*>', t):
        cap, unit, qty = m.group(1), m.group(2), m.group(3)
        if re.search(r"песок|песчан", cap, re.I) and "строит" not in cap.lower():
            continue
        if re.search(r"^песок|песок для строит|песок природн", cap, re.I):
            seg = t[m.end():m.end() + 900]
            pr = re.search(r'MT="([\d.,]+)"', seg)
            tot = re.search(r'TotalCurr="([\d.,]+)"', seg)
            found.append((os.path.basename(p)[:30], cap[:70], unit, qty,
                          pr.group(1) if pr else "", tot.group(1) if tot else ""))
for f in found:
    print(f"  {f[0]:<32}{f[1][:66]}")
    print(f"    ед. {f[2]} | кол-во {f[3]} | цена {f[4]} | сумма {f[5]}")
if not found:
    print("  в сметах ГП песка отдельной позицией нет")
