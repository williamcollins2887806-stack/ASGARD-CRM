# -*- coding: utf-8 -*-
"""ГНБ: какие переходы, длины, трубы — из ТЗ и ПОС."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

# --- ТЗ: всё про переходы и ГНБ
F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\ТЗ 8.1.1 ВОЛС.docx"
d=Document(F)
T="\n".join(p.text.strip() for p in d.paragraphs if p.text.strip())
tab=[]
for tb in d.tables:
    for r in tb.rows:
        cs=[c.text.strip().replace("\n"," ") for c in r.cells]
        o=[]
        for c in cs:
            if not o or o[-1]!=c: o.append(c)
        tab.append(" | ".join(o))
TT=T+"\n"+"\n".join(tab)

print("="*104)
print("ТЗ — ПЕРЕХОДЫ / ПРЕГРАДЫ / ГНБ")
print("="*104)
for kw in [r"переход", r"ГНБ", r"прокол", r"преград", r"футляр", r"Ду\s?\d+"]:
    print(f"\n--- «{kw}» ---")
    n=0
    for m in re.finditer(kw, TT, re.I):
        s=max(0,m.start()-250); e=min(len(TT), m.start()+450)
        frag=re.sub(r"\s+"," ",TT[s:e]).strip()
        print(f"  ...{frag[:640]}...")
        n+=1
        if n>=3: break
    if n==0: print("  —")
