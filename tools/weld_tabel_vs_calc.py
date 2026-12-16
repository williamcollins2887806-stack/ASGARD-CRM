# -*- coding: utf-8 -*-
"""Сверка калькулятора с фактом табеля по работе #354 (ГНШ, ОП Z-44010D).

Факт из CRM (employee_assignments, work_id=354, 01.07–05.08.2026):
  Монтажник/слесарь    12 чел, 231 чел-дн
  Мастер / прораб       5 чел, 161 чел-дн
  Изолировщик           5 чел, 135 чел-дн
  Сварщик               1 чел,  36 чел-дн
  ИТР / ПТО             2 чел,  12 чел-дн
  Прочее (без должн.)   8 чел, 183 чел-дн
  ─────────────────────────────────────
  ИТОГО                34 чел, 759 чел-дн
"""
from __future__ import annotations

import math

SHIFT_H = 11
K_IRV = 0.82
HW = 12000 / 11 * 2
HM = 10000 / 11 * 2
MASTER_RATE = 13000
ITR_RATE = 13000
K_EXP = 2          # коэффициент расходов

# ── факт табеля ──
FACT = {
    "Сварщик": (1, 36),
    "Монтажник/слесарь": (12, 231),
    "Мастер/прораб": (5, 161),
    "Изолировщик": (5, 135),
    "ИТР/ПТО": (2, 12),
    "Прочее": (8, 183),
}
TUBES = 1700
SIDES = 2
WELDS = TUBES * SIDES
DN = 51


def main():
    print("=" * 96)
    print("ФАКТ ТАБЕЛЯ #354 (01.07–05.08.2026)")
    print("=" * 96)
    tot_people = tot_days = 0
    for k, (p, d) in FACT.items():
        print(f"{k:22s} {p:3d} чел  {d:5d} чел-дн")
        tot_people += p
        tot_days += d
    print(f"{'ИТОГО':22s} {tot_people:3d} чел  {tot_days:5d} чел-дн")

    print()
    print("=" * 96)
    print("ФАКТИЧЕСКАЯ ПРОИЗВОДИТЕЛЬНОСТЬ СВАРКИ")
    print("=" * 96)
    welder_days = FACT["Сварщик"][1]
    print(f"Обварок: {WELDS} (1700 труб × 2 стороны), Ду{DN}")
    print(f"Сварщик работал: {welder_days} смен")
    print(f"→ {WELDS / welder_days:.1f} обварок за смену")

    print()
    print("=" * 96)
    print("КАЛЬКУЛЯТОР (РД, ОЗП, демонтаж ДА) vs ФАКТ")
    print("=" * 96)
    k_acc = 1.30
    norm = 94          # Г4 РД
    shifts = WELDS / (norm / k_acc) / K_IRV
    wh = shifts * 1 * SHIFT_H
    fh = shifts * 2 * SHIFT_H
    weld_cost = wh * HW + fh * HM

    dem_norm = 120
    dem_shifts = WELDS / dem_norm / K_IRV
    dem_mh = dem_shifts * 2 * SHIFT_H
    dem_cost = dem_mh * HM

    days = math.ceil(shifts)
    masters = 0.5 * days
    itr = 0.2 * days
    master_cost = masters * MASTER_RATE * K_EXP
    itr_cost = itr * ITR_RATE * K_EXP

    total = weld_cost + dem_cost + master_cost + itr_cost

    print(f"{'статья':32s} {'калькулятор':>16s} {'факт':>16s}")
    print("-" * 68)
    print(f"{'смен сварки':32s} {shifts:16.1f} {welder_days:16d}")
    print(f"{'чел-ч сварки':32s} {wh + fh:16.0f} {'—':>16s}")
    print(f"{'₽ сварка':32s} {weld_cost:16,.0f} {'—':>16s}")
    print(f"{'смен демонтажа':32s} {dem_shifts:16.1f} {'—':>16s}")
    print(f"{'₽ демонтаж':32s} {dem_cost:16,.0f} {'—':>16s}")
    print(f"{'мастеров (чел-дн)':32s} {masters:16.1f} {FACT['Мастер/прораб'][1]:16d}")
    print(f"{'₽ мастера':32s} {master_cost:16,.0f} {'—':>16s}")
    print(f"{'ИТР (чел-дн)':32s} {itr:16.1f} {FACT['ИТР/ПТО'][1]:16d}")
    print(f"{'₽ ИТР':32s} {itr_cost:16,.0f} {'—':>16s}")
    print("-" * 68)
    print(f"{'ИТОГО ₽ без НДС':32s} {total:16,.0f} {'—':>16s}")

    print()
    print("=" * 96)
    print("РАСХОЖДЕНИЯ")
    print("=" * 96)
    print(f"Календарь: калькулятор {days} дн, факт 36 дн (по табелю 01.07–05.08 = 36)")
    print(f"Смен сварки: калькулятор {shifts:.0f}, факт {welder_days}")
    print(f"  → расхождение {abs(shifts - welder_days) / welder_days * 100:.0f}%")
    print(f"Мастера: калькулятор {masters:.0f} чел-дн, факт 161 (там 5 мастеров посменно)")
    print(f"  → калькулятор занижает: 0,5 мастера на звено, а на объекте было 5")

    print()
    print("=" * 96)
    print("ЧТО ЭТО ЛЮДИ ДЕЛАЛИ (759 чел-дн на 3400 обварок)")
    print("=" * 96)
    print("12 монтажников × ~19 дн = вырезка старых труб, зачистка, установка новых,")
    print("развальцовка/подгонка, такелаж, сборка. 135 чел-дн изолировщиков — изоляция.")
    print("Сварщик ОДИН варил 3400 обварок за 36 смен — узкая специализация.")

    print()
    print("=" * 96)
    print("ПЕРЕСЧЁТ ПОД ЗЕМЛЮ (новый объект, без МЛСП-наценки)")
    print("=" * 96)
    for acc_name, kacc in [("Обычный", 1.0), ("Стеснённый", 1.3)]:
        sh = WELDS / (norm / kacc) / K_IRV
        wh_ = sh * SHIFT_H
        fh_ = sh * 2 * SHIFT_H
        wc = wh_ * HW + fh_ * HM
        dsh = WELDS / dem_norm / K_IRV
        dc = dsh * 2 * SHIFT_H * HM
        print(f"{acc_name:12s}: смен сварки {sh:6.1f}, смен демонтажа {dsh:5.1f}, "
              f"₽ сварка {wc:12,.0f}, ₽ демонтаж {dc:11,.0f}, всего {wc + dc:14,.0f}")


if __name__ == "__main__":
    main()
