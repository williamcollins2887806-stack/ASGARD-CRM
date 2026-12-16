# -*- coding: utf-8 -*-
"""Сроки, гарантии, отказ, лимит существенности ОБС."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

F = r"C:\Users\Nikita-ASGARD\Downloads\_zak\ТФ Дог ГСП  039 Договор субподряда.docx"
d = Document(F)
paras=[p.text.strip() for p in d.paragraphs]
txt="\n".join(p for p in paras if p)
TAB=[]
for tb in d.tables:
    rows=[]
    for r in tb.rows:
        cs=[c.text.strip().replace("\n"," ") for c in r.cells]
        out=[]
        for c in cs:
            if not out or out[-1]!=c: out.append(c)
        rows.append(" | ".join(out))
    TAB.append("\n".join(rows))
FULL=txt+"\n"+"\n".join(TAB)

def show(kw,label,ctx=900,limit=4):
    print("\n"+"="*108)
    print(f"### {label} :: {kw}")
    print("="*108)
    n=0
    for m in re.finditer(kw,FULL,re.I):
        s=max(0,m.start()-280); e=min(len(FULL),m.start()+ctx)
        print(f"\n  ...{re.sub(r'\s+',' ',FULL[s:e]).strip()}...")
        n+=1
        if n>=limit: break
    if n==0: print("  НЕ НАЙДЕНО")

show(r"Статья 7\. Сроки|Сроки выполнения Работ|Дата начала Работ|Дата окончания Работ", "СРОКИ", 1100, 3)
show(r"банковск\w+ гаранти", "БАНКОВСКАЯ ГАРАНТИЯ", 900, 4)
show(r"лимит\w*\s+существенност|существенност", "ЛИМИТ СУЩЕСТВЕННОСТИ", 900, 3)
show(r"отказ\w*\s+(от|генподрядчик|субподрядчик)", "ОТКАЗ", 900, 4)
