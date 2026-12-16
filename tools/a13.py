# -*- coding: utf-8 -*-
"""ПОС стр.122: состав городка. И проверка ФОТ Игоря."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")

print("="*108)
print("ТАБЛИЦА 15.2 — СОСТАВ ГОРОДКА (стр. 122-123)")
print("="*108)
for pg in (122,123):
    print(f"\n--- стр.{pg} ---")
    print(d[pg-1].get_text()[:2200])

print("\n"+"="*108)
print("ПРОВЕРКА ФОТ ИГОРЯ: 173 362 000 ₽")
print("="*108)
FOT = 173_362_000
for people in (131, 139, 157):
    print(f"\n  Если {people} чел:")
    for months, label in ((12,"12 мес (как записано)"),(6,"6 мес (реальный сезон)"),
                          (8,"8 мес (сезон + подготовка)")):
        tot = people*months
        per = FOT/tot
        gross = per/1.4966   # налоги 49,66 % (северный тариф)
        print(f"    {label:<24} {tot:>5} чел-мес → {per:>9,.0f} ₽/мес с налогами "
              f"→ {gross:>9,.0f} ₽ на руки")
