# -*- coding: utf-8 -*-
"""Окончание 3.7 + проверка наличия форм в комплекте."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

D=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации"
big=sorted(glob.glob(D+r"\*.DOCX"), key=os.path.getsize, reverse=True)[0]
doc=Document(big)
T="\n".join(p.text.strip() for p in doc.paragraphs if p.text.strip())

i=T.rfind("Перечень документов, подтверждающих правоспособность")
print("="*106)
print("### п.3.7 (продолжение)")
print("="*106)
print(T[i:i+3500])

print("\n"+"="*106)
print("### ФАЙЛЫ В ПАКЕТЕ ФОРМ")
print("="*106)
for f in sorted(glob.glob(D+r"\*")):
    print(f"  {os.path.basename(f)}  ({os.path.getsize(f)/1024:,.0f} KB)")

print("\n"+"="*106)
print("### ТРЕБОВАНИЕ К СРОКУ ДЕЙСТВИЯ ЗАЯВКИ")
print("="*106)
for m in re.finditer(r"Срок действия заявки", T):
    print(f"  ...{re.sub(chr(10),' ',T[max(0,m.start()-150):m.start()+400])}...")
