# -*- coding: utf-8 -*-
"""Остаточная стоимость техники + честный результат Игоря."""
import json, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
H = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools"
M = D("1000000"); n = lambda v: D(str(v))
C = json.load(open(H + r"\_igor_calc.json", encoding="utf-8"))

PRICE = n(C["price_no"])
TOT_SUB = n(C["tot_sub"])
TOT_NOSUB = n(C["tot_nosub"])

# техника по вариантам
TECH_SUB = D("195000000")
TECH_NOSUB = D("359000000")

# износ за один сезон работы в ЯНАО: 15–25 % (мерзлота, болото, мороз)
for wear in (D("0.15"), D("0.20"), D("0.25")):
    res_sub = TECH_SUB * (1 - wear)
    res_nosub = TECH_NOSUB * (1 - wear)
    print("=" * 100)
    print(f"ИЗНОС {wear*100:.0f} % ЗА СЕЗОН")
    print("=" * 100)
    print(f"  Вариант с субподрядом:")
    print(f"    затраты по файлу        {TOT_SUB/M:>14,.1f}")
    print(f"    минус техника (не расход, а актив) {-TECH_SUB/M:>13,.1f}")
    print(f"    = денежные затраты       {(TOT_SUB-TECH_SUB)/M:>14,.1f}")
    print(f"    цена без НДС             {PRICE/M:>14,.1f}")
    print(f"    денежный результат       {(PRICE-(TOT_SUB-TECH_SUB))/M:>+14,.1f}")
    print(f"    остаточная техника       {res_sub/M:>14,.1f}")
    print(f"    ИТОГО с активом          {(PRICE-(TOT_SUB-TECH_SUB)+res_sub)/M:>+14,.1f}")
    print()
    print(f"  Вариант без субподряда:")
    print(f"    затраты по файлу        {TOT_NOSUB/M:>14,.1f}")
    print(f"    минус техника           {-TECH_NOSUB/M:>13,.1f}")
    print(f"    = денежные затраты       {(TOT_NOSUB-TECH_NOSUB)/M:>14,.1f}")
    print(f"    цена без НДС             {PRICE/M:>14,.1f}")
    print(f"    денежный результат       {(PRICE-(TOT_NOSUB-TECH_NOSUB))/M:>+14,.1f}")
    print(f"    остаточная техника       {res_nosub/M:>14,.1f}")
    print(f"    ИТОГО с активом          {(PRICE-(TOT_NOSUB-TECH_NOSUB)+res_nosub)/M:>+14,.1f}")
    print()

print("=" * 100)
print("СРАВНЕНИЕ ВАРИАНТОВ ПО ДЕНЕЖНОМУ РЕЗУЛЬТАТУ (износ 20 %)")
print("=" * 100)
wear = D("0.20")
a = PRICE - (TOT_SUB - TECH_SUB) + TECH_SUB * (1 - wear)
b = PRICE - (TOT_NOSUB - TECH_NOSUB) + TECH_NOSUB * (1 - wear)
print(f"  С субподрядом:   {a/M:>10,.1f} млн")
print(f"  Без субподряда:  {b/M:>10,.1f} млн")
print(f"  Разница:         {(b-a)/M:>+10,.1f} млн")
print()
print("  Вывод: вариант без субподряда выгоднее, потому что техника на 359 млн")
print("  остаётся в собственности. Но это требует денег сейчас и людей в штате.")

# где расхождения в его файле
print("\n" + "=" * 100)
print("ГДЕ В ЕГО ФАЙЛЕ НЕ СХОДИТСЯ")
print("=" * 100)
print(f"1. ГНБ 320 + зимник 320 = 640 в файле, но в разговоре 420 + 470 = 890")
print(f"   расхождение 250 млн")
print(f"2. Содержание по таблице (аренда × месяцы) 68,3 млн")
print(f"   в итоговом блоке 132,7 млн — плюс 64,4 млн без расшифровки")
print(f"3. ФОТ: с субподрядом 173,4 млн, без субподряда 287,7 млн")
print(f"   людей в обоих случаях 131 — почему ФОТ вырос на 114,3 млн?")
print(f"4. Закупка техники: 195 млн с субподрядом vs 359 млн без")
print(f"   но в первом случае 8 единиц ГНБ-техники с нулевой ценой")
print(f"5. Генподряд 50 млн + Генподряд 2 100 млн = 150 млн — что это?")

json.dump(dict(
    tech_sub=str(TECH_SUB), tech_nosub=str(TECH_NOSUB),
    cash_sub=str(TOT_SUB - TECH_SUB), cash_nosub=str(TOT_NOSUB - TECH_NOSUB),
    res_sub_20=str(TECH_SUB * D("0.8")), res_nosub_20=str(TECH_NOSUB * D("0.8")),
    total_sub_20=str(a), total_nosub_20=str(b),
), open(H + r"\_residual.json", "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print("\nwrote _residual.json")
