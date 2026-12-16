# -*- coding: utf-8 -*-
"""Колонки Q, R, S — закупка, содержание в месяц, месяцы. Оба файла."""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

for path, tag in ((r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть.xlsx", "С СУБПОДРЯДОМ"),
                  (r"C:\Users\Nikita-ASGARD\Downloads\Затратная часть без субподряда.xlsx", "БЕЗ СУБПОДРЯДА")):
    ws = load_workbook(path, data_only=True)["По подразделениям"]
    print("\n" + "#" * 116)
    print(f"# {tag}")
    print("#" * 116)
    print(f"{'R':<4}{'наименование':<44}{'T(N,кол)':>9}{'Q закупка':>14}{'R/мес':>12}{'S мес':>7}{'Q+R*S':>14}")
    print("-" * 108)
    t_q = t_rs = 0
    for r in range(3, 41):
        name = ws.cell(row=r, column=1).value
        cnt = ws.cell(row=r, column=14).value        # N — количество
        q = ws.cell(row=r, column=17).value           # Q — закупка
        rm = ws.cell(row=r, column=18).value          # R — содержание/мес
        mo = ws.cell(row=r, column=19).value          # S — месяцев
        if not name:
            continue
        rs = 0
        if isinstance(rm, (int, float)) and isinstance(mo, (int, float)):
            rs = rm * mo
        print(f"{r:<4}{str(name)[:42]:<44}{str(cnt):>9}{str(q):>14}{str(rm):>12}{str(mo):>7}{rs:>14,.0f}")
        if isinstance(q, (int, float)):
            t_q += q
        t_rs += rs
    print("-" * 108)
    print(f"{'':4}{'ИТОГО':<44}{'':>9}{t_q:>14,.0f}{'':>12}{'':>7}{t_rs:>14,.0f}")
    print(f"{'':4}{'ЗАКУПКА + СОДЕРЖАНИЕ':<44}{'':>9}{'':>14}{'':>12}{'':>7}{t_q + t_rs:>14,.0f}")
    print("\nЧеловек (R77, кол. N):", ws.cell(row=77, column=14).value)
    print("Техника (R41, кол. N):", ws.cell(row=41, column=14).value)
