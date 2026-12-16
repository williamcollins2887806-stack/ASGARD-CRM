# -*- coding: utf-8 -*-
"""Калибровка нормы Г4 по факту #354 — перебор вариантов.

ФАКТ:
  3400 обварок (1700 труб Ду51 × 2 стороны), РД, ОЗП
  Сварщики: Богданович 36 + Лупалов 36 + Сивушенко 36 + Петров 1 = 109 чел-дней
  Календарь: 36 дней (01.07–05.08.2026)
  → в среднем 3 сварщика работали параллельно (109/36 = 3,03)

Нужно найти норму N и число сварщиков в звене W, при которых
калькулятор даёт 36 календарных дней.
"""
from __future__ import annotations

import math

WELDS = 3400
K_ACC = 1.30          # ОЗП
K_IRV = 0.82
SHIFT_H = 11
FACT_DAYS = 36
FACT_WELDER_DAYS = 109


def calc(norm: float, welders_in_crew: int):
    """Как формула калькулятора."""
    norm_eff = norm / K_ACC
    welder_shifts = WELDS / norm_eff / K_IRV
    shift_per_post = welder_shifts / welders_in_crew if welders_in_crew else welder_shifts
    days = math.ceil(shift_per_post)
    return welder_shifts, shift_per_post, days


def main():
    print("=" * 84)
    print("ФАКТ: 3400 обварок, 109 чел-дней сварки, 36 календарных дней")
    print("=" * 84)
    print(f"Среднее число сварщиков параллельно: {FACT_WELDER_DAYS / FACT_DAYS:.2f}")
    print()

    print("ПЕРЕБОР: какая норма N при каком числе сварщиков W даёт 36 дней")
    print()
    print(f"{'N (норма)':>10s} {'W':>3s} {'смен-сварщиков':>16s} {'смен/пост':>12s} {'дней':>6s} {'PASS':>6s}")
    print("-" * 60)

    best = []
    for norm in (33, 40, 45, 48, 50, 52, 55, 60):
        for w in (1, 2, 3, 4):
            ws_, sp, days = calc(norm, w)
            ok = "PASS" if days == FACT_DAYS else ""
            if ok:
                best.append((norm, w, ws_, sp, days))
            print(f"{norm:10.0f} {w:3d} {ws_:16.1f} {sp:12.1f} {days:6d} {ok:>6s}")

    print()
    print("=" * 84)
    print("РЕШЕНИЕ")
    print("=" * 84)
    if best:
        for norm, w, ws_, sp, days in best:
            print(f"  Норма {norm:.0f} обварок/смену + {w} сварщика в звене → "
                  f"{ws_:.1f} смен-сварщиков, {sp:.1f} смен/пост, {days} дней ✔")
    else:
        print("  Точного совпадения нет")

    print()
    print("=" * 84)
    print("ПРОВЕРКА ГИПОТЕЗЫ: норма 50 (= 31,2 грязных обварок/смену факт)")
    print("=" * 84)
    print(f"  Грязная производительность по факту: {WELDS / FACT_WELDER_DAYS:.1f} обв/смену")
    print(f"  Чистая норма (÷ k_irv × k_ОЗП): {WELDS / FACT_WELDER_DAYS * K_IRV * K_ACC:.1f}")
    print()
    for w in (1, 2, 3, 4):
        ws_, sp, days = calc(50, w)
        print(f"  норма 50, {w} сварщика: {ws_:6.1f} смен-сварщиков, "
              f"{sp:5.1f} смен/пост, {days:3d} дней")


if __name__ == "__main__":
    main()
