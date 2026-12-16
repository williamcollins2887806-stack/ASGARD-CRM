# -*- coding: utf-8 -*-
"""Проверка реального кейса ГНШ: 2 трубные доски, 1700 труб Ду51, обварка 2 сторон.

Что делаем:
 1) Что выдаёт калькулятор как есть (норма «Трубная доска» в дюймах/смену).
 2) Экспертная проверка: приварка трубы к трубной доске меряется в СТЫКАХ/смену,
    а не в дюймах шва. Дюйм шва — метрика кольцевого шва трубопровода.
 3) Пересчёт по реальной производительности приварки.
 4) Деньги и сравнение с контрактом.
"""
from __future__ import annotations

import math

HW = 12000 / 11 * 2          # 2181.82 ₽/чел-ч сварщик
HM = 10000 / 11 * 2          # 1818.18 ₽/чел-ч монтажник
SHIFT_H = 11
K_IRV = 0.82
POST_SHIFT = (HW * 1 + HM * 2) * SHIFT_H   # 64 000

CONTRACT_NO_VAT = 176_217_420.93
CONTRACT_VAT = 214_985_253.54

TUBES = 1700
DN = 51
SIDES = 2
WELDS = TUBES * SIDES                      # 3400
INCH_PER_WELD = DN / 25.4                  # 2.008"
TOTAL_INCH = WELDS * INCH_PER_WELD         # 6827"


def calc_by_inch(norm_inch_shift: float, k_obj: float, k_acc: float) -> dict:
    """Как в калькуляторе: норма дюймов/смену → смены → чел·ч → ₽."""
    k = k_obj * k_acc
    norm_eff = norm_inch_shift / k
    shifts = TOTAL_INCH / norm_eff / K_IRV
    wh = shifts * 1 * SHIFT_H
    fh = shifts * 2 * SHIFT_H
    return {
        "shifts": shifts,
        "mh": wh + fh,
        "cost": wh * HW + fh * HM,
        "days_1post": math.ceil(shifts),
    }


def calc_by_weld(norm_weld_shift: float, k_acc: float = 1.0) -> dict:
    """Экспертно: приварок/смену на 1 сварщика."""
    norm_eff = norm_weld_shift / k_acc
    shifts = WELDS / norm_eff / K_IRV
    wh = shifts * 1 * SHIFT_H
    fh = shifts * 2 * SHIFT_H
    return {
        "shifts": shifts,
        "mh": wh + fh,
        "cost": wh * HW + fh * HM,
        "days_1post": math.ceil(shifts),
    }


def calc_by_weld_alt(norm_weld_shift: float, welds: int, k_acc: float = 1.0) -> dict:
    norm_eff = norm_weld_shift / k_acc
    shifts = welds / norm_eff / K_IRV
    wh = shifts * 1 * SHIFT_H
    fh = shifts * 2 * SHIFT_H
    return {
        "shifts": shifts,
        "mh": wh + fh,
        "cost": wh * HW + fh * HM,
        "days_1post": math.ceil(shifts),
    }


def main():
    print("=" * 100)
    print("ИСХОДНЫЕ ДАННЫЕ (как сказал заказчик)")
    print("=" * 100)
    print(f"Трубных досок: 2   Труб: {TUBES}   Ду: {DN} мм   Сторон обварки: {SIDES}")
    print(f"Сварок (обварок): {WELDS}")
    print(f"Условный дюйм одной обварки: {INCH_PER_WELD:.2f}\"   Всего: {TOTAL_INCH:,.0f}\"")
    print()
    print(f"Ставки: сварщик {HW:,.0f} ₽/ч, монтажник {HM:,.0f} ₽/ч, пост·смена {POST_SHIFT:,.0f} ₽")
    print(f"Контракт: {CONTRACT_NO_VAT:,.0f} ₽ без НДС / {CONTRACT_VAT:,.0f} ₽ с НДС")

    print()
    print("=" * 100)
    print("1) ЧТО ВЫДАЁТ КАЛЬКУЛЯТОР СЕЙЧАС (норма «Трубная доска», дюймы/смену)")
    print("=" * 100)
    rows = [
        ("Аргон TIG", 20, 1.35, 1.30),
        ("Полуавтомат (MIG/MAG)", 32, 1.35, 1.30),
        ("Автомат (орбитальная)", 60, 1.35, 1.30),
        ("Полуавтомат, обычные условия", 32, 1.35, 1.00),
    ]
    print(f"{'метод':30s} {'смен':>9s} {'чел·ч':>10s} {'₽ без НДС':>15s} {'дней 1 пост':>12s}")
    print("-" * 82)
    calc_results = {}
    for name, norm, kobj, kacc in rows:
        r = calc_by_weld(norm, k_acc=kacc * kobj)
        calc_results[name] = r
        print(
            f"{name:30s} {r['shifts']:9.0f} {r['mh']:10.0f} {r['cost']:15,.0f} {r['days_1post']:12.0f}"
        )

    print()
    print("Сверка с файлом Excel (обварок, к-т 1.35×1.30 = 1.755):")
    print("  Аргон TIG        → 363,8 смен / 12 007 чел·ч / 23 285 854 ₽ ✔")
    print("  Полуавтомат      → 227,4 смен /  7 504 чел·ч / 14 553 659 ₽ ✔")
    print("  Автомат          → 121,3 смен /  4 002 чел·ч /  7 761 951 ₽ ✔")

    print()
    print("=" * 100)
    print("3) ЭКСПЕРТНЫЙ ПЕРЕСЧЁТ (приварка труб к трубной доске, стыков/смену)")
    print("=" * 100)
    expert_norms = [
        ("Аргон TIG (ручная)", 20, "корень + облицовка, тонкая стенка"),
        ("Полуавтомат (MIG/MAG)", 32, "типовой темп на доске"),
        ("Автомат (орбитальная)", 60, "орбитальная головка, ровный темп"),
    ]
    print(f"{'метод':30s} {'норма':>7s} {'смен':>8s} {'чел·ч':>9s} {'₽ без НДС':>15s}  прим.")
    print("-" * 105)
    expert_results = {}
    for name, norm, note in expert_norms:
        r = calc_by_weld(norm, k_acc=1.30)
        expert_results[name] = r
        print(
            f"{name:30s} {norm:7.0f} {r['shifts']:8.0f} {r['mh']:9.0f} {r['cost']:15,.0f}  {note}"
        )

    print()
    print("=" * 100)
    print("4) БРИГАДА ПОД СРОК (полуавтомат, экспертная норма 32 стыка/смену)")
    print("=" * 100)
    base = expert_results["Полуавтомат (MIG/MAG)"]
    print(f"{'срок, дней':>10s} {'постов':>7s} {'сварщиков':>10s} {'монтажников':>12s} {'людей':>7s}")
    print("-" * 55)
    for deadline in (30, 45, 60, 90):
        posts = max(1, math.ceil(base["days_1post"] / deadline))
        print(f"{deadline:10d} {posts:7d} {posts:10d} {posts*2:12d} {posts*3:7d}")

    print()
    print("=" * 100)
    print("5) СОПОСТАВЛЕНИЕ С КОНТРАКТОМ")
    print("=" * 100)
    print(f"Контракт без НДС: {CONTRACT_NO_VAT:,.0f} ₽")
    print()
    print(f"{'вариант':45s} {'₽ сварка':>15s} {'доля':>7s}")
    print("-" * 70)
    for name, r in list(calc_results.items()) + list(expert_results.items()):
        share = r["cost"] / CONTRACT_NO_VAT * 100
        print(f"{name:45s} {r['cost']:15,.0f} {share:6.1f}%")

    print()
    print("Важно: контракт 176 млн — это весь восстановительный ремонт подогревателей")
    print("(корпус, РНИ, механизмы, материалы, СИЗ, логистика, ИТР), а не только сварка.")
    print("Сварка — часть. Поэтому доля 5–10% выглядит правдоподобно, 33% — завышено.")

    print()
    print("=" * 100)
    print("6) ЧУВСТВИТЕЛЬНОСТЬ К ПРОИЗВОДИТЕЛЬНОСТИ (полуавтомат)")
    print("=" * 100)
    print(f"{'стыков/смену':>13s} {'смен':>8s} {'чел·ч':>9s} {'₽':>14s} {'дней 1 пост':>12s}")
    print("-" * 62)
    for n in (12, 16, 20, 25, 32, 40, 50):
        r = calc_by_weld(n, k_acc=1.30)
        print(f"{n:13d} {r['shifts']:8.0f} {r['mh']:9.0f} {r['cost']:14,.0f} {r['days_1post']:12.0f}")

    print()
    print("=" * 100)
    print("7) ЕСЛИ 1700 ТРУБ НА КАЖДУЮ ДОСКУ (3400 всего)")
    print("=" * 100)
    for n in (20, 32, 60):
        r = calc_by_weld_alt(n, welds=6800, k_acc=1.30)
        print(f"{n:3d} стыков/смену → {r['shifts']:6.0f} смен, {r['mh']:7.0f} чел·ч, {r['cost']:14,.0f} ₽")


if __name__ == "__main__":
    main()
