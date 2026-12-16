# -*- coding: utf-8 -*-
"""ПЕРЕСЧЁТ кейса ГНШ #354 с ПРАВИЛЬНЫМ числом сварщиков (2, а не 1).

Факт из employee_assignments (work_id=354, 01.07–05.08.2026):
  field_role='welder':
     10157  (без ФИО, комментарий «сварщик», ставка 15 000 ₽/дн) — 36 смен
     10176  (без ФИО, комментарий «сварщик»)                     — 36 смен
     Лупалов В. А. (должность «Сварщик»)                        — 36 смен
  → 3 записи со сваркой. Лупалов — должность; двое безымянных — field_role=welder.
  ВАЖНО: 10157 и 10176 в поле role_tag имеют «сварщик», позиция пустая —
  поэтому поиск по position их пропускал.

Сварка: 3400 обварок Ду51 (1700 труб × 2 стороны).
"""
from __future__ import annotations

import math

HW = 12000 / 11 * 2      # 2 181,82 ₽/чел-ч сварщик
HM = 10000 / 11 * 2      # 1 818,18 ₽/чел-ч монтажник
SHIFT_H = 11
K_IRV = 0.82
MASTER_RATE = 13000
ITR_RATE = 13000
K_EXP = 2

WELDS = 1700 * 2
TUBES = 1700
FACT_WELDER_SHIFTS = 36
FACT_WELDERS = 2


def main():
    print("=" * 90)
    print("ФАКТ ТАБЕЛЯ #354 — ПО ПОЛЮ field_role (а не по названию должности)")
    print("=" * 90)
    rows = [
        ("welder", 3, 108, "Лупалов + 10157 + 10176"),
        ("worker", 31, None, "слесари, изолировщики, монтажники"),
        ("shift_master", 3, None, "мастера посменно"),
    ]
    for r, p, d, note in rows:
        print(f"{r:14s} {p:3d} записей  {note}")

    print()
    print(f"Сварщиков фактически: {FACT_WELDERS} × {FACT_WELDER_SHIFTS} смен = "
          f"{FACT_WELDERS * FACT_WELDER_SHIFTS} смен сварки")
    print(f"Обварок: {WELDS}")
    per_welder_shift = WELDS / (FACT_WELDERS * FACT_WELDER_SHIFTS)
    print(f"→ {per_welder_shift:.1f} обварок за смену на ОДНОГО сварщика")

    print()
    print("=" * 90)
    print("СРАВНЕНИЕ: было (1 сварщик) vs стало (2 сварщика)")
    print("=" * 90)
    print(f"{'показатель':34s} {'1 сварщик':>14s} {'2 сварщика':>14s}")
    print("-" * 66)
    print(f"{'норма обварок/смену':34s} {WELDS / FACT_WELDER_SHIFTS:14.1f} {per_welder_shift:14.1f}")
    print(f"{'смен на 1 сварщика':34s} {FACT_WELDER_SHIFTS:14d} {FACT_WELDER_SHIFTS:14d}")
    print(f"{'смен всего (сварка)':34s} {FACT_WELDER_SHIFTS:14d} {FACT_WELDER_SHIFTS * 2:14d}")

    print()
    print("=" * 90)
    print("КАЛЬКУЛЯТОР С НОРМОЙ ПОД 2 СВАРЩИКОВ")
    print("=" * 90)
    # Норма для одного сварщика при РД + ОЗП: 3400 / 72 = 47,2 за смену
    fact_norm_per_welder = WELDS / (FACT_WELDERS * FACT_WELDER_SHIFTS)
    # Обратный пересчёт в «чистую» норму (÷ k_irv × k_ОЗП)
    clean_norm = fact_norm_per_welder * K_IRV * 1.30
    print(f"Факт на 1 сварщика: {fact_norm_per_welder:.1f} обварок/смену")
    print(f"Чистая норма Г4 (÷0,82 ×1,30): {clean_norm:.0f} обварок/смену")

    print()
    for label, n_solder in [("1 сварщик в звене", 1), ("2 сварщика в звене", 2)]:
        k_acc = 1.30
        shifts = WELDS / (clean_norm / k_acc) / K_IRV / n_solder
        wh = shifts * n_solder * SHIFT_H
        fh = shifts * 2 * SHIFT_H
        cost = wh * HW + fh * HM
        days = math.ceil(shifts)
        print(f"{label:22s}: смен {shifts:6.1f}, чел-ч {wh + fh:8.0f}, "
              f"₽ {cost:14,.0f}, дней {days:3d}")

    print()
    print("=" * 90)
    print("ПОЛНЫЙ РАСЧЁТ ПОД СРОК 36 ДНЕЙ (как было по факту)")
    print("=" * 90)
    clean = clean_norm
    shifts_1 = WELDS / (clean / 1.30) / K_IRV / FACT_WELDERS
    posts = max(1, math.ceil(shifts_1 / 36))
    print(f"Смен на 1 звено (2 сварщика): {shifts_1:.1f}")
    print(f"Постов под срок 36 дн: {posts}")
    print(f"Сварщиков: {posts * FACT_WELDERS}, монтажников: {posts * 2}")

    wh = shifts_1 * FACT_WELDERS * SHIFT_H * posts
    fh = shifts_1 * 2 * SHIFT_H * posts
    weld_cost = wh * HW + fh * HM
    print(f"Чел-ч сварки: {wh:.0f}, монтажа при сварке: {fh:.0f}")
    print(f"₽ сварка: {weld_cost:,.0f}")

    print()
    print("=" * 90)
    print("ДЕНЬГИ ПО ТАБЕЛЮ (факт ставок из базы)")
    print("=" * 90)
    fact = [
        ("Сварщик 10157", 36, 15000),
        ("Сварщик 10176", 36, 13000),
        ("Сварщик Лупалов", 36, 12000),
        ("Монтажники (12 чел)", 231, 10400),
        ("Мастера (5 чел)", 161, 13000),
        ("Изолировщики (5 чел)", 135, 10500),
        ("ИТР/ПТО (2 чел)", 12, 13000),
        ("Прочее (8 чел)", 183, 12667),
    ]
    tot = 0
    print(f"{'кто':26s} {'чел-дн':>8s} {'₽/дн':>9s} {'₽ всего':>14s}")
    print("-" * 62)
    for who, days, rate in fact:
        sum_ = days * rate
        tot += sum_
        print(f"{who:26s} {days:8d} {rate:9,d} {sum_:14,.0f}")
    print("-" * 62)
    print(f"{'ИТОГО по табелю (ФОТ)':26s} {'':8s} {'':9s} {tot:14,.0f}")
    print(f"С коэффициентом расходов ×2: {tot * 2:,.0f} ₽")
    print(f"Доля в контракте 176 217 421 ₽: {tot * 2 / 176_217_421 * 100:.1f}%")


if __name__ == "__main__":
    main()
