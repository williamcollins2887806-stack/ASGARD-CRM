#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сверка: прошлогодний Азот 901Г (факт) против #2172 (расчёт).

РП: «в прошлом году 4 ТО по 1722 трубки по 6 м, ~40 км, себестоимость 18 млн».
В базе факт: work_expenses 16 114 452 ₽ (cost_fact 15 243 432).
Этот год — #2172: 3388 трубок по 3995 мм.

Считаем погонные метры и удельную себестоимость. Это и есть сверка:
если на километр выходит похоже — расчёт адекватен. Если нет — ищем, где.
"""
from __future__ import annotations

import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# ── Прошлый год (факт) ─────────────────────────────────────────────────────
LY_TUBES_PER = 1722
LY_COUNT = 4
LY_LEN_M = 6.0
LY_COST_FACT = 16114451.96        # work_expenses, работа №11
LY_COST_FIELD = 15243431.96       # cost_fact в карточке работы

# ── Этот год (#2172, расчёт) ───────────────────────────────────────────────
NOW_TUBES = 3388
NOW_LEN_M = 3.995
NOW_COST = 4642152.32

ly_tubes = LY_TUBES_PER * LY_COUNT
ly_m = ly_tubes * LY_LEN_M
ly_km = ly_m / 1000

now_m = NOW_TUBES * NOW_LEN_M
now_km = now_m / 1000


def line(label: str, value: str) -> None:
    print(f"  {label:<38} {value:>18}")


print("═" * 62)
print("ПРОШЛЫЙ ГОД — 901Г-1 и 901Г-2, цех Аммиак-2 (факт, работа №11)")
print("═" * 62)
line("Теплообменников", f"{LY_COUNT}")
line("Трубок в каждом", f"{LY_TUBES_PER:,}")
line("Всего трубок", f"{ly_tubes:,}")
line("Длина трубки", f"{LY_LEN_M:.1f} м")
line("ПОГОННЫХ МЕТРОВ", f"{ly_m:,.0f} м = {ly_km:.2f} км")
print()
line("Себестоимость (work_expenses)", f"{LY_COST_FACT:,.2f} ₽")
line("Себестоимость (cost_fact)", f"{LY_COST_FIELD:,.2f} ₽")
line("Контракт", "21 591 000,00 ₽")
line("На 1 км (по факту расходов)", f"{LY_COST_FACT / ly_km:,.0f} ₽/км")
line("На 1 трубку", f"{LY_COST_FACT / ly_tubes:,.0f} ₽")
line("На 1 погонный метр", f"{LY_COST_FACT / ly_m:,.0f} ₽/м")

print()
print("═" * 62)
print("ЭТОТ ГОД — 901/А, цех Аммиак-1 (тендер #2172, расчёт)")
print("═" * 62)
line("Трубок (2 пучка)", f"{NOW_TUBES:,}")
line("Длина трубки (ТЗ)", f"{NOW_LEN_M:.3f} м")
line("ПОГОННЫХ МЕТРОВ", f"{now_m:,.0f} м = {now_km:.2f} км")
print()
line("Себестоимость (расчёт)", f"{NOW_COST:,.2f} ₽")
line("На 1 км", f"{NOW_COST / now_km:,.0f} ₽/км")
line("На 1 трубку", f"{NOW_COST / NOW_TUBES:,.0f} ₽")
line("На 1 погонный метр", f"{NOW_COST / now_m:,.0f} ₽/м")

print()
print("═" * 62)
print("СВЕРКА")
print("═" * 62)
ratio_km = now_km / ly_km
ratio_cost = NOW_COST / LY_COST_FACT
line("Объём: было → стало", f"{ly_km:.1f} км → {now_km:.1f} км")
line("Объём, %", f"{ratio_km * 100:.0f} %")
line("Трубок, %", f"{NOW_TUBES / ly_tubes * 100:.0f} %")
line("Длина трубки, %", f"{NOW_LEN_M / LY_LEN_M * 100:.0f} %")
print()
line("Себестоимость, %", f"{ratio_cost * 100:.0f} %")
line("Разница объём vs себест", f"{(ratio_cost - ratio_km) * 100:+.0f} п.п.")
print()
line("₽/км прошлый год", f"{LY_COST_FACT / ly_km:,.0f}")
line("₽/км этот год", f"{NOW_COST / now_km:,.0f}")
line("Отношение ₽/км", f"{(NOW_COST / now_km) / (LY_COST_FACT / ly_km):.2f}×")
print()
line("₽/трубку прошлый год", f"{LY_COST_FACT / ly_tubes:,.0f}")
line("₽/трубку этот год", f"{NOW_COST / NOW_TUBES:,.0f}")
line("Отношение ₽/трубку", f"{(NOW_COST / NOW_TUBES) / (LY_COST_FACT / ly_tubes):.2f}×")

print()
print("─" * 62)
print("ВЫВОД")
print("─" * 62)
if abs((ratio_cost - ratio_km) * 100) <= 25:
    print(f"Сопоставимо: объём {ratio_km * 100:.0f} %, себестоимость {ratio_cost * 100:.0f} %.")
    print("Удельная стоимость на километр близка к прошлогодней.")
else:
    print(f"РАСХОЖДЕНИЕ: объём {ratio_km * 100:.0f} %, а себестоимость {ratio_cost * 100:.0f} %.")
    print("Удельная стоимость на километр отличается — надо разобрать, почему.")
    print(f"  прошлый год: {LY_COST_FACT / ly_km:,.0f} ₽/км")
    print(f"  этот год:    {NOW_COST / now_km:,.0f} ₽/км")
