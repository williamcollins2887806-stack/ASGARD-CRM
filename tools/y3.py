# -*- coding: utf-8 -*-
"""Информационная карта: п.4.1.20-4.1.30 — перечень документов."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

D=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации"
big=sorted(glob.glob(D+r"\*.DOCX"), key=os.path.getsize, reverse=True)[0]
doc=Document(big)

# ПЕЧАТАЕМ ТАБЛИЦЫ — информкарта обычно таблицей
print("="*108)
print(f"ТАБЛИЦ (после текста): {len(doc.tables)}")
print("="*108)
for i,tb in enumerate(doc.tables):
    print(f"\n{'#'*104}")
    print(f"# ТАБЛИЦА {i+1} — {len(tb.rows)} строк × {len(tb.columns)} кол")
    print("#"*104)
    for r in tb.rows:
        cs=[]
        for c in r.cells:
            t=re.sub(r"\s+"," ",c.text.strip())
            if not cs or cs[-1]!=t: cs.append(t)
        line=" | ".join(cs)
        if line.strip(" |"):
            print(f"  {line[:400]}")
