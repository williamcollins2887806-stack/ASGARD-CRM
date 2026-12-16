# -*- coding: utf-8 -*-
"""п.3.6 и 3.7 — полный перечень документов. Плюс 4.1.25 целиком."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

D=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации"
big=sorted(glob.glob(D+r"\*.DOCX"), key=os.path.getsize, reverse=True)[0]
doc=Document(big)
T="\n".join(p.text.strip() for p in doc.paragraphs if p.text.strip())

def between(a,b):
    i=T.find(a)
    j=T.find(b,i+5) if i>=0 else -1
    if i<0: return "НЕ НАЙДЕНО: "+a
    if j<0: j=min(len(T),i+9000)
    return T[i:j]

print("="*106)
print("### п.4.1.25 — СОСТАВ ЗАЯВКИ (полный)")
print("="*106)
# из таблицы 3
for tb in doc.tables:
    for r in tb.rows:
        cells=[c.text.strip() for c in r.cells]
        if cells and "4.1.25" in cells[0]:
            print("\n".join(cells))
            break

print("\n"+"="*106)
print("### п.3.6 — ДОКУМЕНТЫ КВАЛИФИКАЦИИ")
print("="*106)
# ищем второе вхождение (не оглавление)
idxs=[m.start() for m in re.finditer(r"Перечень документов, подтверждающих соответствие Участников квалификационным", T)]
print(f"вхождений: {len(idxs)}")
if len(idxs)>=1:
    i=idxs[-1]
    print(T[i:i+6000])
