# -*- coding: utf-8 -*-
"""Проверка: входит ли кабель в МТР 200 млн Игоря."""
import sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
M = D("1000000"); NDS = D("1.22")

CAB_M = D("160182")
CAB_800 = CAB_M * D("800")
CAB_655 = CAB_M * D("800") / NDS      # без НДС

print("=" * 96)
print("КАБЕЛЬ И МТР — ПРОВЕРКА ДВОЙНОГО СЧЁТА")
print("=" * 96)
print(f"  Кабель 160 182 м × 800 ₽ с НДС:  {CAB_800/M:>10,.1f} млн")
print(f"  то же без НДС:                   {CAB_655/M:>10,.1f} млн")
print(f"  МТР по калькуляции Игоря:        {D('200000000')/M:>10,.1f} млн")
print()
print("  Что ещё в МТР, кроме кабеля:")
rest = D("200000000") - CAB_800
print(f"    МТР 200 − кабель 128,1 = {rest/M:,.1f} млн")
print(f"    Это: песок, муфты 81 шт, КИП 528 шт, лента, труба, КОТ")
print()
print("  Если кабель НЕ входит в 200 млн — двойной счёт 128 млн.")
print("  Если входит — считаем 200 млн и кабель отдельно НЕ добавляем.")

print("\n" + "=" * 96)
print("ТРИ ВАРИАНТА РАСЧЁТА")
print("=" * 96)

ASG = D("1630000000") * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
FOT = D("173362000"); SOD = D("132725000"); TECH = D("195000000")
MTR = D("200000000"); BG = D("36500000"); REC = D("10000000")
PRICE = D("1630000000")
CAB_DIFF_NO = D("275.4") * CAB_M        # разница 800-430 с НДС... считаем ниже
CAB_430_VAT = CAB_M * D("430") * NDS
CAB_DIFF = CAB_800 - CAB_430_VAT

VAR = [
    ("А. Кабель ВНУТРИ МТР 200 (без двойного счёта)", MTR, PRICE),
    ("Б. Кабель ОТДЕЛЬНО от МТР (двойной счёт)", MTR + CAB_800, PRICE),
    ("В. Кабель внутри МТР + заказчик вернул разницу", MTR, PRICE + CAB_DIFF),
]
for lbl, mtr_val, inc in VAR:
    exp = ASG + ZIM + GNB + FOT + SOD + TECH + mtr_val + BG + REC
    sal = inc - exp
    print(f"\n  {lbl}")
    print(f"    МТР в расчёте:   {mtr_val/M:>10,.1f}")
    print(f"    Приход:          {inc/M:>10,.1f}")
    print(f"    Расход:          {exp/M:>10,.1f}")
    print(f"    МАРЖА:           {sal/M:>+10,.1f}")

print("\n" + "=" * 96)
print("ВЫВОД")
print("=" * 96)
print(f"""
  Правильно считать вариант А: кабель внутри МТР 200 млн.
  Тогда маржа {(PRICE - (ASG+ZIM+GNB+FOT+SOD+TECH+MTR+BG+REC))/M:+,.1f} млн.
  
  Если заказчик вернёт разницу за кабель {CAB_DIFF/M:,.1f} млн —
  маржа станет {(PRICE+CAB_DIFF - (ASG+ZIM+GNB+FOT+SOD+TECH+MTR+BG+REC))/M:+,.1f} млн.
  
  Вариант Б (двойной счёт) даёт {(PRICE - (ASG+ZIM+GNB+FOT+SOD+TECH+MTR+CAB_800+BG+REC))/M:+,.1f} млн —
  это ошибка, так считать нельзя.
""")
