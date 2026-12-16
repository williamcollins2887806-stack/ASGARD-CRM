# -*- coding: utf-8 -*-
"""Все места про состав заявки и документы."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

D=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации"
big=sorted(glob.glob(D+r"\*.DOCX"), key=os.path.getsize, reverse=True)[0]
doc=Document(big)
T="\n".join(p.text.strip() for p in doc.paragraphs if p.text.strip())
print(f"{len(T)} символов\n")

KEY = r"Заявка на участие в запросе предложений должна|состав заявки|в состав заявки|Заявка должна содержать|должна включать|прикладыва\w+"
for m in re.finditer(KEY, T, re.I):
    s=max(0,m.start()-200); e=min(len(T), m.start()+2000)
    print("\n"+"="*106)
    print(f"[{m.start()}]")
    print("="*106)
    print(re.sub(r"\n{2,}","\n",T[s:e])[:2100])
