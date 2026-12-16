# -*- coding: utf-8 -*-
"""Что ПОС реально требует по траншее: песок или просеянный грунт, рыхление или нет."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
print("страниц:", len(d))
full = []
for i, p in enumerate(d):
    full.append((i + 1, p.get_text()))

KWS = ["постел", "просеян", "песч", "песок", "мерзл", "рыхлен", "клин-молот",
       "траншеекопат", "роторн", "присыпк", "засыпк", "0,6 м", "сигнальн"]
hits = {k: [] for k in KWS}
for pg, t in full:
    tt = t.replace("\n", " ")
    for k in KWS:
        for m in re.finditer(k, tt, re.I):
            s = max(0, m.start() - 260)
            hits[k].append((pg, tt[s:m.start() + 320]))

for k in ["постел", "просеян", "песч", "0,6 м", "рыхлен"]:
    print("\n" + "=" * 104)
    print(f"ПО ЗАПРОСУ «{k}» — найдено {len(hits[k])}")
    print("=" * 104)
    seen = set()
    for pg, frag in hits[k][:6]:
        key = frag[:90]
        if key in seen:
            continue
        seen.add(key)
        print(f"\n[стр. {pg}] {frag.strip()[:520]}")
