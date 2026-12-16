# -*- coding: utf-8 -*-
"""ПОС: нормативная продолжительность и климат для сезонности."""
import fitz, re, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd\ПОС.pdf")
for pg in (124, 125, 126):
    print("\n" + "=" * 108)
    print(f"СТР {pg}")
    print("=" * 108)
    print(d[pg-1].get_text()[:2500])

print("\n" + "=" * 108)
print("ПОИСК ДАТ НАЧАЛА И ОКОНЧАНИЯ")
print("=" * 108)
for i, p in enumerate(d):
    t = p.get_text().replace("\n", " ")
    for m in re.finditer(r"(начало|окончани|ввод|срок)[^.]{0,80}(20\d\d|январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)", t, re.I):
        s = m.group(0).strip()
        if len(s) > 15:
            print(f"  [стр.{i+1}] {s[:150]}")
