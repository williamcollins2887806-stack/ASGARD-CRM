# -*- coding: utf-8 -*-
"""ТЗ: сроки. Договор: аванс %, отложенный платёж, неустойка."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

# ---- ТЗ
F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\ТЗ 8.1.1 ВОЛС.docx"
d=Document(F)
t="\n".join(p.text.strip() for p in d.paragraphs if p.text.strip())
tab=[]
for tb in d.tables:
    for r in tb.rows:
        cs=[c.text.strip().replace("\n"," ") for c in r.cells]
        out=[]
        for c in cs:
            if not out or out[-1]!=c: out.append(c)
        tab.append(" | ".join(out))
T=t+"\n"+"\n".join(tab)
print(f"ТЗ: {len(d.paragraphs)} абзацев, {len(d.tables)} таблиц, {len(T)} символов")

print("\n"+"="*108)
print("ТЗ — СРОКИ")
print("="*108)
for kw in [r"срок", r"начал\w*\s+работ", r"окончани", r"календарн\w*\s+дн", r"этап"]:
    print(f"\n--- {kw} ---")
    n=0
    for m in re.finditer(kw,T,re.I):
        s=max(0,m.start()-180); e=min(len(T),m.start()+320)
        frag=re.sub(r"\s+"," ",T[s:e]).strip()
        if any(c.isdigit() for c in frag) or "20" in frag:
            print(f"  ...{frag}...")
            n+=1
        if n>=4: break
    if n==0: print("  —")

print("\n"+"="*108)
print("ТЗ — ПЕРВЫЕ 3500 СИМВОЛОВ")
print("="*108)
print(T[:3500])
