# -*- coding: utf-8 -*-
"""ПОС: сезонность, сроки строительства, таяние зимника, температура."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")

def find(kws, limit=4, ctx=500):
    for kw in kws:
        hits = []
        for i, p in enumerate(d):
            t = p.get_text().replace("\n", " ")
            for m in re.finditer(kw, t, re.I):
                s = max(0, m.start() - 150)
                hits.append((i + 1, t[s:m.start() + ctx]))
        print("\n" + "=" * 106)
        print(f"«{kw}» — найдено {len(hits)}")
        print("=" * 106)
        seen = set()
        for pg, frag in hits[:limit]:
            k = frag[:70]
            if k in seen: continue
            seen.add(k)
            print(f"\n[стр. {pg}] {frag.strip()[:560]}")

find(["продолжительность строительства", "срок строительства", "сроки строительства"], 4)
find(["сезон", "оттаиван", "положительн.{0,20}температур"], 3)
