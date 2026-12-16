# -*- coding: utf-8 -*-
"""Стр 86 — перечень работ с песком; стр 55-56 — карьеры."""
import fitz, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
for pg in (85, 86, 55, 56):
    print("\n" + "=" * 106)
    print(f"СТР {pg}")
    print("=" * 106)
    print(d[pg-1].get_text()[:2200])
