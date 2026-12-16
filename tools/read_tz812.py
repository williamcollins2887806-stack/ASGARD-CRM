# -*- coding: utf-8 -*-
"""Что за тендер 2460094115: ТЗ, форма КП, состав смет."""
import os, sys, zipfile
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document

TZ = r"C:\Users\Nikita-ASGARD\Downloads\96027245_ТЗ-8.1.2-ВОЛС.docx"
print("=" * 106)
print("ТЗ 8.1.2 ВОЛС")
print("=" * 106)
d = Document(TZ)
print(f"параграфов: {len(d.paragraphs)}, таблиц: {len(d.tables)}")
for i, p in enumerate(d.paragraphs[:80]):
    t = p.text.strip()
    if t:
        print(f"  {t[:170]}")
