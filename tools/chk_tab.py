# -*- coding: utf-8 -*-
import sys
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document
d = Document(r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\15_Разбор_калькуляции_Игоря.docx")
for ti, tb in enumerate(d.tables):
    hdr = [c.text for c in tb.rows[0].cells]
    if len(hdr) == 3 and "субподряд" in " ".join(hdr).lower():
        print(f"\n=== ТАБЛИЦА {ti} ({len(tb.rows)} строк) ===")
        for r in tb.rows:
            print("  " + " | ".join(f"{c.text:>16}" for c in r.cells))
