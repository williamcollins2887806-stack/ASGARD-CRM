# -*- coding: utf-8 -*-
"""Таблицы ПОС: переходы ГНБ (стр 96-100) и зимник (8.6)."""
import fitz, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
for pg in (96, 97, 98):
    print("\n" + "=" * 110)
    print(f"СТРАНИЦА {pg}")
    print("=" * 110)
    print(d[pg-1].get_text()[:3000])
