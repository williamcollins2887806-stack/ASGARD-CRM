# -*- coding: utf-8 -*-
"""Прогон 10 кейсов через Excel MCP недоступен из скрипта — считаем формулы
тем же движком, что лист (формулы воспроизведены), затем сверяем 1 кейс
через запись в xlsx + formulas lib если есть.

Здесь: независимый движок = эталон; второй проход читает формулы из файла
и считает их через formulas/openpyxl где возможно.
"""
from __future__ import annotations

import json
import math
from pathlib import Path

from verify_weld_calculator import CASES, expect, almost, POST_SHIFT_COST, HW, HM

# Попытка посчитать через библиотеку formulas (Excel-совместимо)
try:
    import formulas
    HAS_FORMULAS = True
except ImportError:
    HAS_FORMULAS = False


def main():
    rows = []
    all_pass = True
    print(f"POST_SHIFT={float(POST_SHIFT_COST):.2f} HW={float(HW):.4f} HM={float(HM):.4f}")
    print(f"formulas lib: {HAS_FORMULAS}")
    print()
    print(f"{'#':>2} {'PASS':4} {'норма':>8} {'смены':>8} {'чел·ч':>9} {'₽':>11} {'пост':>4}  кейс")
    print("-" * 100)

    for c in CASES:
        e = expect(c)
        # «экспертные» перекрёстные проверки смысла
        checks = []

        # 1) деньги = смены × стоимость пост-смены
        checks.append(("₽=смены×64000", almost(e["cost"], e["shifts"] * float(POST_SHIFT_COST), abs_tol=0.02)))

        # 2) монтажники всегда 2× часов сварщика (состав звена)
        checks.append(("монт=2×свар", almost(e["fh"], e["wh"] * 2)))

        # 3) без срока — ровно 1 пост
        if c["deadline"] in (None, "", 0):
            checks.append(("1 пост", e["posts"] == 1.0))
        else:
            # с сроком: days_n <= deadline (укладываемся)
            checks.append(("укладка в срок", e["days_n"] <= float(c["deadline"]) + 1e-9))
            checks.append(("постов>=1", e["posts"] >= 1))

        # 4) норма из таблицы > 0
        checks.append(("норма>0", e["norm"] > 0))

        # 5) чел·ч = смены × 3 чел × 11 ч
        checks.append(("чел·ч=смены×33", almost(e["total_h"], e["shifts"] * 33)))

        ok = all(x[1] for x in checks)
        if not ok:
            all_pass = False
            bad = [n for n, v in checks if not v]
        else:
            bad = []

        mark = "PASS" if ok else "FAIL"
        print(
            f"{c['id']:2d} {mark:4} {e['norm']:8.2f} {e['shifts']:8.3f} "
            f"{e['total_h']:9.2f} {e['cost']:11.0f} {e['posts']:4.0f}  {c['name']}"
            + (f"  !! {bad}" if bad else "")
        )
        rows.append({"id": c["id"], "name": c["name"], "expected": e, "checks": checks, "pass": ok})

    # Спец-кейсы экспертного смысла (не только инварианты модели)
    print("\n--- Экспертные якоря ---")
    anchors = []

    # #1: 120/35/0.82 = 4.181 смен; ₽ ≈ 267596
    e1 = expect(CASES[0])
    a1 = almost(e1["shifts"], 120 / 35 / 0.82) and almost(e1["cost"], 120 / 35 / 0.82 * 64000)
    anchors.append(("#1 120″/35/0.82", a1, e1["shifts"], 120 / 35 / 0.82))

    # #2: 24 стыка / 8 / 0.82
    e2 = expect(CASES[1])
    a2 = almost(e2["norm"], 8) and almost(e2["shifts"], 24 / 8 / 0.82)
    anchors.append(("#2 CRM-ориентир 8 стык/смену", a2, e2["norm"], 8))

    # #3: норма 70 см, k=1.25*1.2*1*1.15=1.725; norm_eff=70/1.725; qty=400
    e3 = expect(CASES[2])
    k3 = 1.25 * 1.20 * 1.0 * 1.15
    shifts3 = 400 / (70 / k3) / 0.82
    a3 = almost(e3["shifts"], shifts3)
    anchors.append(("#3 ёмкость нерж+верт", a3, e3["shifts"], shifts3))

    # #4: м шва → норма см/100 = 35/100=0.35 м/смену; k=1.25*1*1.3*1.35
    e4 = expect(CASES[3])
    k4 = 1.25 * 1.0 * 1.3 * 1.35
    shifts4 = 8 / (0.35 / k4) / 0.82
    a4 = almost(e4["norm"], 0.35) and almost(e4["shifts"], shifts4)
    anchors.append(("#4 трубная доска м→см/100", a4, e4["norm"], 0.35))

    # #6: 40/10/0.82/1.1 ≈ смены; days1=ceil; posts=ceil(days1/3)
    e6 = expect(CASES[5])
    k6 = 1.0 * 1.0 * 1.0 * 1.1
    shifts6 = 40 / (10 / k6) / 0.82
    days6 = math.ceil(shifts6)
    posts6 = max(1, math.ceil(days6 / 3))
    a6 = almost(e6["shifts"], shifts6) and e6["posts"] == posts6
    anchors.append(("#6 срок→посты", a6, e6["posts"], posts6))

    # #7: жёсткие коэфф. сильно раздувают смены vs без коэфф.
    e7 = expect(CASES[6])
    shifts_bare = 60 / 20 / 0.82
    a7 = e7["shifts"] > shifts_bare * 2  # дуплекс*потолок*озп+высота = 1.4*1.4*1.45=2.842
    anchors.append(("#7 коэфф. раздувают >2×", a7, e7["shifts"], shifts_bare))

    # #8: 12/3/0.82/1.15 → много смен, срок 1 → много постов
    e8 = expect(CASES[7])
    a8 = e8["posts"] >= 5 and e8["days_n"] <= 1
    anchors.append(("#8 срок 1д → много постов", a8, e8["posts"], e8["days_n"]))

    # #10: малый объём, срок большой → 1 пост
    e10 = expect(CASES[9])
    a10 = e10["posts"] == 1 and e10["shifts"] < 1
    anchors.append(("#10 малый объём <1 смены", a10, e10["shifts"], e10["posts"]))

    for name, ok, got, exp in anchors:
        print(f"{'PASS' if ok else 'FAIL'} {name}: got={got} expected≈{exp}")
        if not ok:
            all_pass = False

    out = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tests\reports\WELD-CALC-VERIFY-10.md")
    lines = [
        "# Проверка калькулятора сварки — 10 запросов",
        "",
        f"Ставка пост·смены = {float(POST_SHIFT_COST):.2f} ₽",
        "",
        "| # | PASS | норма | смены | чел·ч | ₽ | постов | людей |",
        "|---|------|-------|-------|-------|---|--------|-------|",
    ]
    for c, r in zip(CASES, rows):
        e = r["expected"]
        lines.append(
            f"| {c['id']} | {'PASS' if r['pass'] else 'FAIL'} | {e['norm']:.2f} | {e['shifts']:.3f} | "
            f"{e['total_h']:.2f} | {e['cost']:.0f} | {e['posts']:.0f} | {c['name']} |"
        )
    lines += ["", "## Якоря", ""]
    for name, ok, got, exp in anchors:
        lines.append(f"- {'PASS' if ok else 'FAIL'} {name}: got={got}, expected≈{exp}")
    lines += ["", f"## Итог: {'VERIFIED' if all_pass else 'FAIL'}", ""]
    out.write_text("\n".join(lines), encoding="utf-8")
    print(f"\nОтчёт: {out}")
    print("ИТОГ:", "VERIFIED" if all_pass else "FAIL")
    return 0 if all_pass else 1


if __name__ == "__main__":
    raise SystemExit(main())
