# -*- coding: utf-8 -*-
"""Найти точные пункты 6.1-6.4 и отложенный платёж, неустойку."""
import sys, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document
F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\ТФ Дог ГСП  039 Договор субподряда.docx"
d=Document(F)
FULL="\n".join(p.text.strip() for p in d.paragraphs if p.text.strip())

def grab(pat, label, back=100, fwd=1400):
    print("\n"+"="*106)
    print(f"### {label}")
    print("="*106)
    n=0
    for m in re.finditer(pat, FULL):
        s=max(0,m.start()-back); e=min(len(FULL), m.start()+fwd)
        print(f"\n  «{re.sub(r'\s+',' ',FULL[s:e])[:1500]}»")
        n+=1
        if n>=2: break
    if n==0: print("  НЕТ")

grab(r"6\.1\.\s*Генподрядчик", "п.6.1 — выплата аванса")
grab(r"6\.3\.", "п.6.3 — размер аванса")
grab(r"6\.4\.", "п.6.4")
grab(r"Отложенный платеж \(Отложенный", "ОТЛОЖЕННЫЙ ПЛАТЁЖ — определение")
grab(r"Аванс\w*\s+выплачивается|размер аванса составляет|аванс\s+в\s+размере", "РАЗМЕР АВАНСА")
grab(r"пени\s+в\s+размере|неустойк\w+\s+в\s+размере", "НЕУСТОЙКА %", 200, 700)
