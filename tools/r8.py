# -*- coding: utf-8 -*-
"""Переходы через реки: ищем в ПОС и ТЗ."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")

print("#"*104)
print("# ПОС: реки, водные преграды")
print("#"*104)
d=fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
for i,p in enumerate(d):
    t=p.get_text().replace("\n"," ")
    for m in re.finditer(r"(водн\w+ преград|переход\w*\s+через\s+р\.|через реку|р\.\s?[А-ЯЁ][а-яё\-]+)", t, re.I):
        s=max(0,m.start()-200)
        frag=re.sub(r"\s+"," ",t[s:m.start()+400]).strip()
        if any(k in frag.lower() for k in ["гнб","бурен","переход","преград"]):
            print(f"\n[стр.{i+1}] {frag[:560]}")
