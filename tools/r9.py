# -*- coding: utf-8 -*-
"""ПОС стр.97-99: таблица 8.5 — все переходы ГНБ с преградами и бентонитом."""
import fitz, sys
sys.stdout.reconfigure(encoding="utf-8")
d=fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
for pg in (97,98,99):
    print("\n"+"="*110)
    print(f"СТР {pg}")
    print("="*110)
    print(d[pg-1].get_text())
