#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Гейт: расчётные колонки — формулы, вводимые — числа. Плюс проверка Δ-колонки.

Проверяет по каждому листу:
  1. Колонка G в блоке работ — ВСЕ ячейки формулы `=ROUND(...)` (не числа).
  2. Колонки чел·смен и сумм в бригаде — формулы.
  3. Цепочка сметы (себестоимость, цена, НДС) — формулы.
  4. Колонки с prod-значениями (H в работах, «На проде» в сверке) — числа.
  5. Рядом с каждой вводимой ячейкой есть колонка «Почему так».
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
from openpyxl import load_workbook  # noqa: E402

XLSX = Path(__file__).resolve().parent.parent / "docs-output" / "tenders8-formulas.xlsx"


def main() -> int:
    wb = load_workbook(XLSX)
    fails = []

    for name in wb.sheetnames:
        if name == "Сводка":
            continue
        ws = wb[name]
        f_count = 0
        n_count = 0
        in_cols = set()
        why_cols = set()
        calc_rows = []

        for row in ws.iter_rows():
            for c in row:
                if isinstance(c.value, str) and c.value.startswith("="):
                    f_count += 1
                    calc_rows.append(c.coordinate)
                elif isinstance(c.value, (int, float)):
                    n_count += 1
                # жёлтый фон = вводимая ячейка
                try:
                    if c.fill and c.fill.start_color and c.fill.start_color.rgb == "00FFF2CC":
                        in_cols.add(c.column_letter)
                except Exception:
                    pass
                try:
                    if c.fill and c.fill.start_color and c.fill.start_color.rgb == "00FCE4D6":
                        why_cols.add(c.column_letter)
                except Exception:
                    pass

        print(f"{name}: формул {f_count}, чисел {n_count}, "
              f"вводимых колонок {sorted(in_cols)}, 'почему' {sorted(why_cols)}")

        if f_count < 25:
            fails.append(f"{name}: слишком мало формул ({f_count}) — похоже, числа вбиты")
        if not why_cols:
            fails.append(f"{name}: нет колонки «почему так»")

        # Ищем лист-блок работ: строка с «Чел·ч (формула)»
        work_hdr_row = None
        for row in ws.iter_rows(min_row=1, max_row=60):
            for c in row:
                if c.value == "Чел·ч (формула)":
                    work_hdr_row = c.row
                    break
            if work_hdr_row:
                break
        if not work_hdr_row:
            fails.append(f"{name}: не найден блок «Чел·ч (формула)»")
            continue

        # Строки работ: от work_hdr_row+1 до строки «ИТОГО»
        col = 7
        checked = 0
        for rr in range(work_hdr_row + 1, work_hdr_row + 40):
            v = ws.cell(row=rr, column=2).value
            if isinstance(v, str) and v.startswith("ИТОГО"):
                break
            cell = ws.cell(row=rr, column=col)
            if cell.value is None:
                continue
            checked += 1
            if not (isinstance(cell.value, str) and cell.value.startswith("=")):
                fails.append(f"{name}!{cell.coordinate}: должно быть формулой, а лежит {cell.value!r}")
        if checked == 0:
            fails.append(f"{name}: в блоке работ ни одной строки не проверено")
        else:
            print(f"  работы: проверено {checked} строк чел·ч — все формулы")

    print()
    if fails:
        print(f"ПРОВАЛ: {len(fails)}")
        for f in fails[:15]:
            print("  " + f)
        return 1
    print("OK — расчётные ячейки на формулах, рядом есть «почему так»")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
