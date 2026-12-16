# -*- coding: utf-8 -*-
"""п.4.1.15 альтернативы, п.2.10 уторговывание, п.2.4 разъяснения."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

D=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации"
big=sorted(glob.glob(D+r"\*.DOCX"), key=os.path.getsize, reverse=True)[0]
doc=Document(big)

print("="*104)
print("### п.4.1.15 — АЛЬТЕРНАТИВНЫЕ ПРЕДЛОЖЕНИЯ (из таблицы)")
print("="*104)
for tb in doc.tables:
    for r in tb.rows:
        cs=[c.text.strip() for c in r.cells]
        if cs and ("4.1.15" in cs[0] or "Альтернатив" in " ".join(cs)):
            print("  " + " | ".join(cs))

T="\n".join(p.text.strip() for p in doc.paragraphs if p.text.strip())

def g(pat,label,ctx=1400,limit=2):
    print("\n"+"="*104)
    print(f"### {label}")
    print("="*104)
    n=0
    for m in re.finditer(pat,T,re.I):
        s=max(0,m.start()-150); e=min(len(T),m.start()+ctx)
        print(f"\n  ...{re.sub(chr(10),' ',T[s:e]).strip()[:1400]}...")
        n+=1
        if n>=limit: break
    if n==0: print("  НЕ НАЙДЕНО")

g(r"Уторговывание цен заявок", "п.2.10 УТОРГОВЫВАНИЕ")
g(r"Разъяснение положений документации", "п.2.4 РАЗЪЯСНЕНИЯ")
