# -*- coding: utf-8 -*-
"""Закупочная документация: аванс, ОБС, сроки, условия, отказ."""
import sys, glob, re
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

files = glob.glob(r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\**\*.DOCX", recursive=True)
target = [f for f in files if "акуп" in f or len(f) > 100][0]
print(f"Файл: {target}\n")

d = Document(target)
paras = [p.text.strip() for p in d.paragraphs]
txt = "\n".join(p for p in paras if p)
print(f"Абзацев: {len(paras)}, таблиц: {len(d.tables)}, символов: {len(txt)}\n")

print("="*104)
print("ТЕКСТ")
print("="*104)
print(txt[:9000])
