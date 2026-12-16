# -*- coding: utf-8 -*-
"""ПОС стр.91-94: полная технология ГНБ + таблица 8.5 (бентонит)."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
for pg in (91,92,93,94,95):
    print("\n"+"="*108)
    print(f"СТР {pg}")
    print("="*108)
    print(d[pg-1].get_text()[:2400])
