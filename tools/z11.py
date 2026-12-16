# -*- coding: utf-8 -*-
"""Договор: ст.6 аванс целиком, отложенный платёж, неустойка, расторжение."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\ТФ Дог ГСП  039 Договор субподряда.docx"
d=Document(F)
paras=[p.text.strip() for p in d.paragraphs]
txt="\n".join(p for p in paras if p)
FULL=txt

def block(start_kw, end_kw, label, limit=1):
    print("\n"+"="*108)
    print(f"### {label}")
    print("="*108)
    n=0
    for m in re.finditer(start_kw, FULL, re.I):
        s=m.start()
        e2=FULL.find(end_kw, s+10)
        if e2<0: e2=min(len(FULL), s+4000)
        frag=re.sub(r"\s+"," ",FULL[s:e2])
        print(f"\n{frag[:3800]}")
        n+=1
        if n>=limit: break
    if n==0: print("  НЕ НАЙДЕНО")

block(r"Статья 6\. Авансирование", r"6\.5\.", "СТ.6 АВАНС (начало)")
print("\n\n")
block(r"6\.5\.", r"6\.9\.", "АВАНС п.6.5–6.8")
