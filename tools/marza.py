# -*- coding: utf-8 -*-
"""Обратный счёт: какая маржа заложена в 470 и 420. Плюс чувствительность."""
import json, os, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
HERE = os.path.dirname(os.path.abspath(__file__))
P = json.load(open(os.path.join(HERE, "_podkluch.json"), encoding="utf-8"))
M = D("1000000"); n = lambda v: D(str(v))

GCOST = n(P["gnb"]["cost"]); ZCOST = n(P["zim"]["cost"])
GP = n(P["gnb"]["price"]); ZP = n(P["zim"]["price"])
IG = D("470000000"); IZ = D("420000000")

print("=" * 112)
print("ОБРАТНЫЙ СЧЁТ: КАКАЯ МАРЖА ЗАЛОЖЕНА В 470 И 420")
print("=" * 112)
print(f"{'':<16}{'Себес':>16}{'Игорь':>16}{'Наценка':>12}{'Маржа к цене':>16}")
print("-" * 80)
for nm, c, p in [("ГНБ", GCOST, IG), ("Зимник", ZCOST, IZ)]:
    markup = (p - c) / c * 100
    margin = (p - c) / p * 100
    print(f"{nm:<16}{c/M:>16,.1f}{p/M:>16,.1f}{markup:>11,.0f}%{margin:>15,.0f}%")
print("-" * 80)
tc = GCOST + ZCOST; tp = IG + IZ
print(f"{'ИТОГО':<16}{tc/M:>16,.1f}{tp/M:>16,.1f}{(tp-tc)/tc*100:>11,.0f}%{(tp-tc)/tp*100:>15,.0f}%")

print(f"""
Для сравнения: нормальная маржа субподрядчика в ЯНАО — 15–30 % к цене.
В 470 млн по ГНБ заложено {(IG-GCOST)/IG*100:.0f} % маржи. Это не субподряд, это продажа
оборудования с трёхкратной наценкой.
""")

print("=" * 112)
print("ЧУВСТВИТЕЛЬНОСТЬ: А ЕСЛИ Я ЧЕГО-ТО НЕ УЧЁЛ")
print("=" * 112)
print("Проверяю, при каких допущениях 470 и 420 становятся оправданными.\n")

print("ГНБ — что должно быть, чтобы выйти на 470 с маржой 30 %:")
need_cost = IG / D("1.30")
print(f"  Нужна себестоимость {need_cost/M:,.0f} млн. У меня {GCOST/M:,.0f} млн.")
print(f"  Разрыв {need_cost/M - GCOST/M:,.0f} млн. Во что это может превратиться:")
print(f"    • проходка не 4 778 м, а {need_cost/GCOST*D('4778'):,.0f} м — в "
      f"{need_cost/GCOST:.1f} раза больше, чем в ПОС")
print(f"    • установок не 2, а {need_cost/GCOST*D('2'):.0f} одновременно")
print(f"    • срок не 4 месяца, а 6")
print(f"  Но ПОС табл. 8.5 даёт 4 778 м и 16 переходов. Если Игорь считал другое — пусть покажет.\n")

print("Зимник — что должно быть, чтобы выйти на 420 с маржой 30 %:")
need_cost_z = IZ / D("1.30")
print(f"  Нужна себестоимость {need_cost_z/M:,.0f} млн. У меня {ZCOST/M:,.0f} млн.")
print(f"  Разрыв {need_cost_z/M - ZCOST/M:,.0f} млн:")
print(f"    • дорога не 120 км, а {need_cost_z/ZCOST*D('120'):,.0f} км")
print(f"    • 3 сезона содержания вместо 2")
print(f"    • песок не 3 920 м³, а {need_cost_z/ZCOST*D('3920'):,.0f} м³")
print(f"  В схеме колонн написано: 120 км, 40 дней, 3 920 м³ песка. Если считал другое — пусть покажет.\n")

print("=" * 112)
print("ГЛАВНОЕ, ЧТО ЭТО МЕНЯЕТ")
print("=" * 112)
PRICE_NO = n(P["deal"]["price_no"])
OURT = n(P["deal"]["our_total"])
print(f"{'':<40}{'Субы 890':>16}{'Под ключ +30 %':>18}")
print("-" * 76)
print(f"{'Субподряд':<40}{D('890000000')/M:>16,.1f}{n(P['total']['price'])/M:>18,.1f}")
av1 = PRICE_NO - D("890000000"); av2 = PRICE_NO - n(P["total"]["price"])
print(f"{'Остаток на наши работы':<40}{av1/M:>16,.1f}{av2/M:>18,.1f}")
print(f"{'Нам нужно':<40}{OURT/M:>16,.1f}{OURT/M:>18,.1f}")
print(f"{'РЕЗУЛЬТАТ':<40}{(av1-OURT)/M:>+16,.1f}{(av2-OURT)/M:>+18,.1f}")
print(f"\nРазница {(av2-av1)/M:,.0f} млн — столько мы теряем на одной только переплате субподряду.")
print(f"И это ещё ДО того, как Асгард заберёт свои 100 млн.")
av3 = av2 - D("100000000")
print(f"\nЕсли Асгард забирает 100 млн: остаток {av3/M:,.1f}, "
      f"результат {(av3-OURT)/M:+,.1f} млн — всё равно плюс.")

json.dump(dict(
    gnb=dict(cost=str(GCOST), igor=str(IG), markup=str((IG-GCOST)/GCOST*100),
             margin=str((IG-GCOST)/IG*100), need_cost=str(need_cost)),
    zim=dict(cost=str(ZCOST), igor=str(IZ), markup=str((IZ-ZCOST)/ZCOST*100),
             margin=str((IZ-ZCOST)/IZ*100), need_cost=str(need_cost_z)),
    total=dict(cost=str(tc), igor=str(tp), markup=str((tp-tc)/tc*100),
               margin=str((tp-tc)/tp*100)),
    deal=dict(avail890=str(av1), avail_fair=str(av2), ours=str(OURT),
              res890=str(av1-OURT), resfair=str(av2-OURT),
              resfair_100=str(av3-OURT)),
), open(os.path.join(HERE, "_marza.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print(f"\nwrote _marza.json")
