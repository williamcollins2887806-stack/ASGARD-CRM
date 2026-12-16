# -*- coding: utf-8 -*-
"""Подбор состава ФОТ/материалов/прочих по приложениям под итог 22 500 000 (с опционом)."""
from __future__ import annotations

from decimal import Decimal as D
from itertools import product

QTY = {"Прил. 1": 1, "Прил. 2": 1, "Прил. 3": 1, "Прил. 4.1": 1, "Прил. 4.2": 2,
       "Прил. 4.3": 2, "Прил. 4.4": 1, "Прил. 4.5": 4, "Прил. 5": 1, "Прил. 6": 1,
       "Прил. 7": 1, "Прил. 8": 1}

# целевые ФОТ по приложениям (на 1 комплекс/узел), тыс. руб.
FOT_TARGET = {
    "Прил. 1": 220, "Прил. 2": 240, "Прил. 3": 435, "Прил. 4.1": 1300,
    "Прил. 4.2": 500, "Прил. 4.3": 500, "Прил. 4.4": 660, "Прил. 4.5": 250,
    "Прил. 5": 700, "Прил. 6": 275, "Прил. 7": 110, "Прил. 8": 220,
}
RATES = [55, 80, 75, 65, 85]  # тыс. руб./смена


def solve(amount: int):
    """подобрать (n55,n80,n75,n65,n85) чтобы сумма=amount, минимум людей-смен."""
    best = None
    for n55 in range(0, amount // 55 + 1):
        for n80 in range(0, amount // 80 + 1):
            for n75 in range(0, amount // 75 + 1):
                for n65 in range(0, amount // 65 + 1):
                    rem = amount - (55 * n55 + 80 * n80 + 75 * n75 + 65 * n65)
                    if rem < 0:
                        continue
                    if rem % 85 == 0:
                        n85 = rem // 85
                        key = (n55 + n80 + n75 + n65 + n85, n55, n80, n75, n65, n85)
                        if best is None or key < best:
                            best = key
    return best


def main():
    tot_fot = 0
    for k, v in FOT_TARGET.items():
        sol = solve(v)
        print(k, v, sol)
        tot_fot += v * QTY[k]
    print("FOT total", tot_fot)
    # проверка итога
    fot_total = D(7380000)
    nr = fot_total * D("0.55")
    mat_total = D(3054000)
    eq_total = D(1107000)
    direct = fot_total + nr + mat_total + eq_total
    margin = direct * D("0.10")
    unfore = direct * D("0.05")
    services = direct + margin + unfore + D(3004000)
    print("direct", direct, "margin", margin, "unf", unfore, "services target check", services)


if __name__ == "__main__":
    main()
