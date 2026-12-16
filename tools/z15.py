# -*- coding: utf-8 -*-
"""Отказ после победы, РНП, требования допуска, ОБС приложение 9."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

# --- документация: уклонение, РНП
D=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации"
big=sorted(glob.glob(D+r"\*.DOCX"), key=os.path.getsize, reverse=True)[0]
doc=Document(big)
T="\n".join(p.text.strip() for p in doc.paragraphs if p.text.strip())

print("="*106)
print("УКЛОНЕНИЕ ОТ ЗАКЛЮЧЕНИЯ ДОГОВОРА / РНП")
print("="*106)
for kw in [r"уклонивш", r"недобросовестн", r"реестр недобросовестных", r"обязан\w*\s+заключить", r"вправе отказаться от заключения"]:
    print(f"\n--- «{kw}» ---")
    n=0
    for m in re.finditer(kw, T, re.I):
        s=max(0,m.start()-350); e=min(len(T), m.start()+700)
        print(f"  ...{re.sub(r'[ \t]+',' ',T[s:e]).strip()[:900]}...")
        n+=1
        if n>=2: break
    if n==0: print("  —")

print("\n"+"="*106)
print("СРОК ПОДПИСАНИЯ ДОГОВОРА")
print("="*106)
for m in re.finditer(r"подписа\w+ договор\w*", T, re.I):
    s=max(0,m.start()-400); e=min(len(T), m.start()+600)
    frag=re.sub(r"\s+"," ",T[s:e])
    if re.search(r"\d+\s*\(?\w*\)?\s*(рабоч|календарн)", frag, re.I):
        print(f"  ...{frag[:800]}...")
