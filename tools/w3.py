# -*- coding: utf-8 -*-
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации\Форма 8_Согласие с условиями договора.DOC"
raw=open(F,"rb").read()
t=raw.decode("utf-16-le","ignore")
i=t.find("Согласие с предлагаемыми")
print("="*100)
print("ФОРМА 8 — ТЕКСТ ОТ НАЧАЛА")
print("="*100)
frag=t[max(0,i-600):i+3000]
for line in frag.split("\n"):
    s=re.sub(r"[^\u0400-\u04FF\u0020-\u007E№«»—–\"'.,;:()\[\]/%+\-]","",line).strip()
    s=re.sub(r"\s{2,}"," ",s)
    if len(s)>2:
        print(f"  {s[:190]}")
