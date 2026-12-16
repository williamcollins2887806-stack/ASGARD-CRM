# -*- coding: utf-8 -*-
"""Что можно оговорить: альтернативы, Форма 8, отклонение, уторговывание."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

D=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации"
big=sorted(glob.glob(D+r"\*.DOCX"), key=os.path.getsize, reverse=True)[0]
doc=Document(big)
T="\n".join(p.text.strip() for p in doc.paragraphs if p.text.strip())

def g(pat, label, ctx=800, limit=3):
    print("\n"+"="*104)
    print(f"### {label} :: {pat}")
    print("="*104)
    n=0
    for m in re.finditer(pat, T, re.I):
        s=max(0,m.start()-250); e=min(len(T), m.start()+ctx)
        print(f"\n  ...{re.sub(chr(10),' ',T[s:e]).strip()[:900]}...")
        n+=1
        if n>=limit: break
    if n==0: print("  НЕ НАЙДЕНО")

g(r"Альтернативн", "АЛЬТЕРНАТИВНЫЕ ПРЕДЛОЖЕНИЯ", 900, 4)
g(r"отклони\w+ заявк", "ОСНОВАНИЯ ОТКЛОНЕНИЯ", 900, 5)
g(r"уторгов", "УТОРГОВЫВАНИЕ", 700, 3)
g(r"протокол\w*\s+разноглас|оговорк|замечани\w*\s+к\s+договору", "ОГОВОРКИ/РАЗНОГЛАСИЯ", 800, 4)
