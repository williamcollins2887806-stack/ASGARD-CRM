# -*- coding: utf-8 -*-
"""ПОС: зимник, переправы, плиты, ГНБ, футляры, приямки."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
P = r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf"
d = fitz.open(P)

def find(kws, limit=4, ctx=400):
    for kw in kws:
        hits = []
        for i, p in enumerate(d):
            t = p.get_text().replace("\n", " ")
            for m in re.finditer(kw, t, re.I):
                s = max(0, m.start() - 120)
                hits.append((i + 1, t[s:m.start() + ctx]))
        print("\n" + "=" * 104)
        print(f"«{kw}» — найдено {len(hits)}")
        print("=" * 104)
        seen = set()
        for pg, frag in hits[:limit]:
            k = frag[:70]
            if k in seen:
                continue
            seen.add(k)
            print(f"\n[стр. {pg}] {frag.strip()[:520]}")

print("СТРАНИЦ:", len(d))
find(["зимн.{0,20}автодорог", "намораживан", "ледов.{0,15}переправ"], 3)
find(["плиты", "ПДН|ПАГ|дорожн.{0,20}плит"], 3)
