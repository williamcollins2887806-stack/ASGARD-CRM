# -*- coding: utf-8 -*-
"""Главная закупочная документация (88 КБ docx)."""
import sys, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

files = glob.glob(r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\**\*.DOCX", recursive=True)
big = sorted(files, key=os.path.getsize, reverse=True)[:3]
for f in big: print(f"{os.path.getsize(f)/1024:>7,.0f} KB  {os.path.basename(f)}")
target = big[0]
print(f"\n=== {target} ===")

d = Document(target)
paras=[p.text.strip() for p in d.paragraphs]
txt="\n".join(p for p in paras if p)
print(f"Абзацев {len(paras)}, таблиц {len(d.tables)}, символов {len(txt)}\n")

print("="*106)
print(txt[:12000])
