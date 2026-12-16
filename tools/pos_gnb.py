# -*- coding: utf-8 -*-
"""ПОС: ГНБ, футляры, приямки, песок, постель."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
P = r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf"
d = fitz.open(P)

def find(kws, limit=3, ctx=450):
    for kw in kws:
        hits = []
        for i, p in enumerate(d):
            t = p.get_text().replace("\n", " ")
            for m in re.finditer(kw, t, re.I):
                s = max(0, m.start() - 130)
                hits.append((i + 1, t[s:m.start() + ctx]))
        print("\n" + "=" * 104)
        print(f"«{kw}» — найдено {len(hits)}")
        print("=" * 104)
        seen = set()
        for pg, frag in hits[:limit]:
            k = frag[:70]
            if k in seen: continue
            seen.add(k)
            print(f"\n[стр. {pg}] {frag.strip()[:560]}")

find(["футляр", "приям", "протяжк"], 3)
find(["песок|песчан|песка"], 4)
find(["две труб|двух труб|2 труб|резервн.{0,15}нит"], 3)
