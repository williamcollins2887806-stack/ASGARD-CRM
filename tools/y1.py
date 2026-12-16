# -*- coding: utf-8 -*-
"""Перечень документов для заявки: формы, приложения, требования."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

D=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации"
big=sorted(glob.glob(D+r"\*.DOCX"), key=os.path.getsize, reverse=True)[0]
doc=Document(big)
paras=[p.text.strip() for p in doc.paragraphs]
T="\n".join(p for p in paras if p)

def sect(start, end, label):
    print("\n"+"="*108)
    print(f"### {label}")
    print("="*108)
    i=T.find(start)
    if i<0:
        print("  НЕ НАЙДЕНО:", start); return
    j=T.find(end, i+10)
    if j<0: j=min(len(T), i+7000)
    frag=T[i:j]
    frag=re.sub(r"\n{2,}", "\n", frag)
    print(frag[:6500])

sect("3.6", "3.8", "3.6 ДОКУМЕНТЫ КВАЛИФИКАЦИИ + 3.7 ПРАВОСПОСОБНОСТЬ")
