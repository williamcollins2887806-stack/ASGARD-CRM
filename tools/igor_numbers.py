# -*- coding: utf-8 -*-
"""Точные цифры из обоих файлов Игоря."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

P1 = r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть.xlsx"
P2 = r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть без субподряда.xlsx"

for path in (P1, P2):
    print("\n" + "#" * 108)
    print("#", "С СУБПОДРЯДОМ (Затратная часть.xlsx)" if path == P1 else "БЕЗ СУБПОДРЯДА")
    print("#" * 108)
    ws = load_workbook(path, data_only=True)["По подразделениям"]
    print("\n--- ИТОГОВЫЙ БЛОК R78-R90 ---")
    for r in range(78, ws.max_row + 1):
        row = []
        for c in range(1, ws.max_column + 1):
            v = ws.cell(row=r, column=c).value
            if v is not None:
                row.append(f"C{c}={v}")
        if row:
            print(f"  R{r}: " + " | ".join(row))
    print("\n--- ТЕХНИКА: закупка (колонки M,N,O) ---")
    tot_q = tot_cost = 0
    for r in range(3, 42):
        name = ws.cell(row=r, column=1).value
        q = ws.cell(row=r, column=13).value      # M — Итого
        cost = ws.cell(row=r, column=15).value   # O
        if name and (q or cost):
            print(f"  R{r:<3} {str(name)[:44]:<46} кол={q}  стоимость={cost}")
        if isinstance(q, (int, float)): tot_q += q
        if isinstance(cost, (int, float)): tot_cost += cost
    print(f"  ИТОГО единиц: {tot_q:.0f} | стоимость техники: {tot_cost:,.0f}")
    print("\n--- ЛЮДИ R44-R77 ---")
    tot_p = 0
    for r in range(45, 78):
        name = ws.cell(row=r, column=1).value
        q = ws.cell(row=r, column=13).value
        if name and q:
            print(f"  R{r:<3} {str(name)[:40]:<42} {q}")
        if isinstance(q, (int, float)): tot_p += q
    print(f"  ИТОГО людей: {tot_p:.0f}")
