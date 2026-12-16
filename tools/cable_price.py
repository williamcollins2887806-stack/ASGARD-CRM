# -*- coding: utf-8 -*-
"""Цены и количества кабеля из смет ГП."""
import glob, os, re, sys, zipfile
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D

D_ = r"C:\Users\Nikita-ASGARD\Downloads\Сметы_x\Сметы"

def grab(p, code_marker):
    with zipfile.ZipFile(p) as z:
        t = z.read("Data.xml").decode("cp1251", "ignore")
    out = []
    for m in re.finditer(r"<Position\b[^>]*>", t):
        tag = m.group(0)
        if code_marker not in tag:
            continue
        seg = t[m.end():m.end() + 1200]
        cap = re.search(r'Caption="([^"]*)"', tag)
        qty = re.search(r'Quantity="([\d.,]+)"', tag) or re.search(r'Qty="([\d.,]+)"', tag)
        cost = re.search(r'Cost="([\d.,]+)"', seg) or re.search(r'Price="([\d.,]+)"', seg)
        tot = re.search(r'Total="([\d.,]+)"', seg)
        out.append((cap.group(1)[:90] if cap else "", qty.group(1) if qty else "?",
                    cost.group(1) if cost else "?", tot.group(1) if tot else "?"))
    return out

print("=" * 104)
print("ЦЕНЫ КАБЕЛЯ В СМЕТАХ ГАЗПРОМА")
print("=" * 104)
codes = {"С113-368634-С": "ОПН-ДА2-06-048А08-80,0 (48 волокон)",
         "С113-469340-С": "ОПН-ДА2-06-072А12-80,0 (72 волокна)",
         "С113-469995-С": "ОПН-ДА2-06-096А16-80,0 (96 волокон)"}
for p in sorted(glob.glob(os.path.join(D_, "*.gsfx"))):
    for code, desc in codes.items():
        rows = grab(p, code)
        for cap, qty, cost, tot in rows:
            print(f"  {os.path.basename(p)[:34]:<36}{desc[:36]:<38}")
            print(f"      кол-во {qty:>12} | цена {cost:>14} | сумма {tot:>16}")
