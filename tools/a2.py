# -*- coding: utf-8 -*-
"""ПОС стр.38-46: ВПС, городок, вместимость. И сметы: ВЗиС, зимнее."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
for pg in range(38, 47):
    t = d[pg-1].get_text()
    if any(k in t.lower() for k in ["впс","посел","вместим","питани","столов","жил"]):
        print("\n"+"="*106)
        print(f"СТР {pg}")
        print("="*106)
        print(t[:1900])
