# -*- coding: utf-8 -*-
"""Критерии оценки заявок."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

D=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации"
big=sorted(glob.glob(D+r"\*.DOCX"), key=os.path.getsize, reverse=True)[0]
doc=Document(big)
T="\n".join(p.text.strip() for p in doc.paragraphs if p.text.strip())

for kw in [r"критери\w*\s+(оценки|сопоставления)", r"оценка заявок", r"наиболее низк\w+ цен"]:
    print("\n"+"="*104)
    print(f"### {kw}")
    print("="*104)
    n=0
    for m in re.finditer(kw, T, re.I):
        s=max(0,m.start()-100); e=min(len(T), m.start()+1600)
        frag=re.sub(r"\n"," ",T[s:e])
        if "2 2." in frag[:200]: continue
        print(f"\n  ...{frag.strip()[:1500]}...")
        n+=1
        if n>=2: break
    if n==0: print("  НЕ НАЙДЕНО")
