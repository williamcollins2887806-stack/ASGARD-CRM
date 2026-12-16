# -*- coding: utf-8 -*-
"""Договор субподряда: аванс, ОБС, банковское сопровождение, сроки, отказ."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

F = r"C:\Users\Nikita-ASGARD\Downloads\_zak\ТФ Дог ГСП  039 Договор субподряда.docx"
d = Document(F)
paras=[p.text.strip() for p in d.paragraphs]
txt="\n".join(p for p in paras if p)
print(f"Абзацев {len(paras)}, таблиц {len(d.tables)}, символов {len(txt)}\n")

TAB=[]
for i,tb in enumerate(d.tables):
    rows=[]
    for r in tb.rows:
        cs=[c.text.strip().replace("\n"," ") for c in r.cells]
        out=[]
        for c in cs:
            if not out or out[-1]!=c: out.append(c)
        rows.append(" | ".join(out))
    TAB.append(f"\n--- ТАБЛИЦА {i+1} ---\n"+"\n".join(rows))
FULL = txt+"\n"+"\n".join(TAB)

def show(kw,label,ctx=1000,limit=5):
    print("\n"+"="*108)
    print(f"### {label} :: {kw}")
    print("="*108)
    n=0
    for m in re.finditer(kw,FULL,re.I):
        s=max(0,m.start()-300); e=min(len(FULL),m.start()+ctx)
        frag=re.sub(r"\s+"," ",FULL[s:e])
        print(f"\n  ...{frag.strip()}...")
        n+=1
        if n>=limit: break
    if n==0: print("  НЕ НАЙДЕНО")

show(r"аванс", "АВАНС", 1200, 6)
show(r"банковско[ег]\s+сопровождени|отдельно?го?\s+(банковского\s+)?сч[её]т|обособленн", "ОБС / СЧЁТ", 1000, 5)
