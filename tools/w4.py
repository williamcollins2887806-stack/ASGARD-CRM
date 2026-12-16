# -*- coding: utf-8 -*-
"""Форма 8: весь читаемый текст."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации\Форма 8_Согласие с условиями договора.DOC"
t=open(F,"rb").read().decode("utf-16-le","ignore")
i=t.find("Форма 8")
frag=t[i:i+9000]
out=[]
for line in frag.split("\n"):
    s="".join(ch for ch in line if "\u0400"<=ch<="\u04FF" or ch in " .,;:()№«»—–\"'-/%0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")
    s=re.sub(r"\s{2,}"," ",s).strip()
    if len(s)>15: out.append(s)
print("="*104)
for s in out[:40]:
    print(f"  {s[:210]}")
