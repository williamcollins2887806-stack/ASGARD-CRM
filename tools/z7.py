# -*- coding: utf-8 -*-
"""Аванс, ОБС, обеспечения, сроки, отказ от подписания."""
import sys, glob, os, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

files = glob.glob(r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\**\*.DOCX", recursive=True)
big = sorted(files, key=os.path.getsize, reverse=True)
target = big[0]
d = Document(target)
paras=[p.text.strip() for p in d.paragraphs]
txt="\n".join(p for p in paras if p)

# таблицы тоже
tabtxt=[]
for i,tb in enumerate(d.tables):
    rows=[]
    for r in tb.rows:
        cells=[c.text.strip().replace("\n"," ") for c in r.cells]
        # дедуп объединённых
        out=[]
        for c in cells:
            if not out or out[-1]!=c: out.append(c)
        rows.append(" | ".join(out))
    tabtxt.append(f"\n--- ТАБЛИЦА {i+1} ---\n" + "\n".join(rows))
TAB="\n".join(tabtxt)

FULL = txt + "\n\n" + TAB

def show(kw, label, ctx=900, limit=4):
    print("\n" + "="*108)
    print(f"### {label}  (поиск: {kw})")
    print("="*108)
    n=0
    for m in re.finditer(kw, FULL, re.I):
        s=max(0,m.start()-250); e=min(len(FULL), m.start()+ctx)
        frag=FULL[s:e].replace("\n"," ")
        frag=re.sub(r"\s+"," ",frag)
        print(f"\n  [{m.start()}] ...{frag.strip()}...")
        n+=1
        if n>=limit: break
    if n==0: print("  не найдено")

show(r"аванс", "АВАНС", 900, 6)
show(r"обеспечени[ея]\s+(исполнени|договор)", "ОБЕСПЕЧЕНИЕ ДОГОВОРА", 900, 4)
show(r"ОБС", "ОБС", 700, 5)
