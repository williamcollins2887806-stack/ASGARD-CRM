# -*- coding: utf-8 -*-
"""ТЗ: состав работ — что входит. Сверка с ВОР."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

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

i=T.find("Состав работ")
print("="*104)
print("ТЗ — СОСТАВ РАБОТ")
print("="*104)
print(T[i:i+3000] if i>0 else "не найдено")

print("\n"+"="*104)
print("ТЗ — ТАБЛИЦА ОБЪЁМОВ (первая таблица)")
print("="*104)
for line in tab[:60]:
    print(f"  {line[:180]}")
