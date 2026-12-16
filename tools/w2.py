# -*- coding: utf-8 -*-
"""Форма 8 (согласие с договором) + п.4.1.15 альтернативы + уторговывание п.2.10."""
import sys, re, glob, os
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

# --- Форма 8
F=r"C:\Users\Nikita-ASGARD\Downloads\_zak\_x\Пакет документов закупочной документации\Форма 8_Согласие с условиями договора.DOC"
raw=open(F,"rb").read()
print(f"Форма 8: {len(raw)} байт")
s=None
for enc in ("utf-8","cp1251"):
    try:
        t=raw.decode(enc)
        if "<html" in t.lower() or "<?xml" in t.lower():
            s=t; print(f"  HTML в {enc}"); break
    except Exception: pass
if s is None:
    # OLE - utf-16
    t=raw.decode("utf-16-le","ignore")
    if sum(1 for ch in t if "\u0400"<=ch<="\u04FF")>50: s=t; print("  UTF-16")
if s:
    x=re.sub(r"<style.*?</style>"," ",s,flags=re.S|re.I)
    x=re.sub(r"<[^>]+>","\n",x)
    x=x.replace("&nbsp;"," ").replace("&quot;",'"').replace("&amp;","&")
    lines=[re.sub(r"[ \t]+"," ",l).strip() for l in x.split("\n")]
    lines=[l for l in lines if len(l)>3]
    print("\n"+"="*100); print("### ФОРМА 8 — СОДЕРЖАНИЕ"); print("="*100)
    for l in lines[:70]: print(f"  {l[:200]}")
