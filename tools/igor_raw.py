# -*- coding: utf-8 -*-
"""Сырые ячейки обоих файлов — все колонки, без догадок."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

P1 = r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть.xlsx"
P2 = r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть без субподряда.xlsx"

for path, tag in ((P1, "С СУБПОДРЯДОМ"), (P2, "БЕЗ СУБПОДРЯДА")):
    ws = load_workbook(path, data_only=True)["По подразделениям"]
    print("\n" + "#" * 112)
    print(f"# {tag} — {ws.max_row} x {ws.max_column}")
    print("#" * 112)
    print("\nШапка R2, все колонки:")
    for c in range(1, ws.max_column + 1):
        v = ws.cell(row=2, column=c).value
        if v:
            print(f"  C{c:<2} ({chr(64+c) if c<=26 else 'A'+chr(64+c-26)}): {str(v)[:70]}")
    print("\nТЕХНИКА — колонки M, N, O по строкам с числами:")
    print(f"  {'R':<4}{'наименование':<46}{'M(Итого)':>10}{'N':>10}{'O(стоимость)':>16}")
    for r in range(3, 42):
        name = ws.cell(row=r, column=1).value
        m = ws.cell(row=r, column=13).value
        nn = ws.cell(row=r, column=14).value
        o = ws.cell(row=r, column=15).value
        if name:
            print(f"  {r:<4}{str(name)[:44]:<46}{str(m):>10}{str(nn):>10}{str(o):>16}")
    print("\nR41 (итоги техники):", [ws.cell(row=41, column=c).value for c in range(11, 16)])
    print("\nЛЮДИ — R77 итог:", [ws.cell(row=77, column=c).value for c in range(11, 16)])
    print("\nИТОГОВЫЙ БЛОК:")
    for r in range(79, ws.max_row + 1):
        vals = [(c, ws.cell(row=r, column=c).value) for c in range(1, ws.max_column + 1)]
        vals = [(c, v) for c, v in vals if v is not None]
        if vals:
            print(f"  R{r}: " + " | ".join(f"C{c}={v}" for c, v in vals))
