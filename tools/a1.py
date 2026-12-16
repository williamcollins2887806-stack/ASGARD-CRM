# -*- coding: utf-8 -*-
"""Аудит: ПОС — вахтовый режим, ФОТ, проживание, городок, техника."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
print(f"Страниц: {len(d)}")

def find(kws, limit=3, ctx=700):
    for kw in kws:
        hits=[]
        for i,p in enumerate(d):
            t=p.get_text().replace("\n"," ")
            for m in re.finditer(kw,t,re.I):
                s=max(0,m.start()-200)
                hits.append((i+1,t[s:m.start()+ctx]))
        print("\n"+"="*104)
        print(f"«{kw}» — {len(hits)}")
        print("="*104)
        seen=set()
        for pg,f in hits[:limit]:
            k=f[:60]
            if k in seen: continue
            seen.add(k)
            print(f"\n[стр.{pg}] {f.strip()[:740]}")

# вахтовый режим
find(["вахтов"], 3, 400)
