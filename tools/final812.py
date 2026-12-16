# -*- coding: utf-8 -*-
"""Финальная сводка сравнения 8.1.2 и 8.1.1 — оба направления, чисто."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from decimal import Decimal as D, ROUND_HALF_UP
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
M = D("1000000"); NDS = D("1.22")

KM_812 = D("120.941"); KM_OUR = D("160.182")
NMC_VAT = D("589016237"); NMC_NO = Q2(NMC_VAT / NDS)
SM_812 = D("299128675.50"); K = NMC_NO / SM_812

OUR_VAT = D("1630000000"); OUR_NO = Q2(OUR_VAT / NDS)
ZIM_VAT = D("470000000"); GNB_VAT = D("420000000")
ZIM = Q2(ZIM_VAT / NDS); GNB = Q2(GNB_VAT / NDS)

LIN_SM = D("158720876.24")          # сметы 5-2 (кабельные линии)
LIN_NO = Q2(LIN_SM * K)             # в ценах НМЦ
REST = OUR_NO - ZIM - GNB           # наша цена без зимника и ГНБ

print("=" * 100)
print("ИСХОДНЫЕ ДАННЫЕ")
print("=" * 100)
print(f"  8.1.2: НМЦ {NMC_NO/M:,.1f} млн без НДС, кабель {KM_812} км")
print(f"         из них линейная часть (сметы 5-2): {LIN_NO/M:,.1f} млн = "
      f"{LIN_SM/SM_812*100:.0f} % смет")
print(f"         остальное (узлы связи, промбазы, ВЗиС, рекультивация): "
      f"{(NMC_NO-LIN_NO)/M:,.1f} млн")
print()
print(f"  8.1.1: цена {OUR_NO/M:,.1f} млн без НДС, кабель {KM_OUR} км")
print(f"         зимник {ZIM/M:,.1f} + ГНБ {GNB/M:,.1f} = {(ZIM+GNB)/M:,.1f}")
print(f"         остальное {REST/M:,.1f} млн")

print("\n" + "=" * 100)
print("УДЕЛЬНАЯ ЦЕНА НА КИЛОМЕТР")
print("=" * 100)
u812 = LIN_NO / KM_812
uour = REST / KM_OUR
print(f"  8.1.2 линейная:   {u812/M:>8,.2f} млн/км")
print(f"  8.1.1 без зим/ГНБ:{uour/M:>8,.2f} млн/км")
print(f"  Отношение:        {u812/uour:>8,.2f}")

print("\n" + "=" * 100)
print("МЕТОД 1: НАШУ ЦЕНУ → НА КИЛОМЕТРЫ 8.1.2")
print("=" * 100)
m1 = uour * KM_812
print(f"  Наша удельная {uour/M:,.2f} × {KM_812} км = {m1/M:,.1f} млн")
print(f"  Фактическая линейная часть 8.1.2:     {LIN_NO/M:,.1f} млн")
print(f"  РАСХОЖДЕНИЕ:                          {(m1-LIN_NO)/M:>+8,.1f} млн "
      f"({(m1/LIN_NO-1)*100:>+.0f} %)")
print(f"  → наша цена на километр в {uour/u812:.1f} раза выше, чем 8.1.2")

print("\n" + "=" * 100)
print("МЕТОД 2: 8.1.2 → НА НАШИ КИЛОМЕТРЫ + ЗИМНИК И ГНБ")
print("=" * 100)
m2 = u812 * KM_OUR
tot2 = m2 + ZIM + GNB
print(f"  {u812/M:,.2f} × {KM_OUR} км = {m2/M:,.1f} млн")
print(f"  + зимник {ZIM/M:,.1f} + ГНБ {GNB/M:,.1f}")
print(f"  = {tot2/M:,.1f} млн")
print(f"  Наша цена:                            {OUR_NO/M:,.1f} млн")
print(f"  РАСХОЖДЕНИЕ:                          {(tot2-OUR_NO)/M:>+8,.1f} млн "
      f"({(tot2/OUR_NO-1)*100:>+.0f} %)")

print("\n" + "=" * 100)
print("ПРОВЕРКА: А ЕСЛИ ДОБАВИТЬ УЗЛЫ СВЯЗИ И ПРОМБАЗЫ")
print("=" * 100)
# в 8.1.2 есть узлы связи на 2 промбазах. У нас их нет отдельно?
extra = NMC_NO - LIN_NO
m3 = u812 * KM_OUR + extra + ZIM + GNB
print(f"  Если наш этап тоже требует узлов связи на {extra/M:,.1f} млн:")
print(f"  {tot2/M:,.1f} + {extra/M:,.1f} = {m3/M:,.1f} млн")
print(f"  Наша цена {OUR_NO/M:,.1f} — расхождение {(m3-OUR_NO)/M:+,.1f} млн "
      f"({(m3/OUR_NO-1)*100:+.0f} %)")
print()
print("  Но в нашем КП узлы связи отдельной строкой не выделены —")
print("  они, вероятно, внутри глав 1-7. Значит сравнение по линейной части честнее.")
