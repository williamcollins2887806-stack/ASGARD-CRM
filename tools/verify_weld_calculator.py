# -*- coding: utf-8 -*-
"""10 экспертных проверок калькулятора сварки ASGARD."""
from __future__ import annotations

import math
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

from openpyxl import load_workbook

XLSX = Path(r"C:\Users\Nikita-ASGARD\Desktop\Калькулятор_сварки_ASGARD.xlsx")

# ── таблицы из листа 3 (как в файле) ──────────────────────────────────────
INCH = {
    "Ручная (РД / MMA)": {"Труба": 20, "Ёмкость": 16, "Деталь": 18, "Трубная доска": 10, "Оборудование": 14},
    "Полуавтомат (MIG/MAG)": {"Труба": 35, "Ёмкость": 28, "Деталь": 30, "Трубная доска": 16, "Оборудование": 24},
    "Автомат (орбитальная)": {"Труба": 55, "Ёмкость": 45, "Деталь": 48, "Трубная доска": 26, "Оборудование": 40},
    "Лазер": {"Труба": 70, "Ёмкость": 58, "Деталь": 62, "Трубная доска": 32, "Оборудование": 50},
    "Аргон TIG": {"Труба": 18, "Ёмкость": 14, "Деталь": 16, "Трубная доска": 9, "Оборудование": 12},
}
JOINT = {
    "Ручная (РД / MMA)": {"Труба": 5, "Ёмкость": 4, "Деталь": 5, "Трубная доска": 2, "Оборудование": 3},
    "Полуавтомат (MIG/MAG)": {"Труба": 8, "Ёмкость": 6, "Деталь": 7, "Трубная доска": 3, "Оборудование": 5},
    "Автомат (орбитальная)": {"Труба": 12, "Ёмкость": 9, "Деталь": 10, "Трубная доска": 5, "Оборудование": 8},
    "Лазер": {"Труба": 15, "Ёмкость": 12, "Деталь": 13, "Трубная доска": 6, "Оборудование": 10},
    "Аргон TIG": {"Труба": 4, "Ёмкость": 3, "Деталь": 4, "Трубная доска": 2, "Оборудование": 3},
}
CM = {
    "Ручная (РД / MMA)": {"Труба": 90, "Ёмкость": 70, "Деталь": 80, "Трубная доска": 45, "Оборудование": 60},
    "Полуавтомат (MIG/MAG)": {"Труба": 150, "Ёмкость": 120, "Деталь": 130, "Трубная доска": 70, "Оборудование": 100},
    "Автомат (орбитальная)": {"Труба": 240, "Ёмкость": 190, "Деталь": 210, "Трубная доска": 110, "Оборудование": 160},
    "Лазер": {"Труба": 320, "Ёмкость": 260, "Деталь": 280, "Трубная доска": 150, "Оборудование": 220},
    "Аргон TIG": {"Труба": 70, "Ёмкость": 55, "Деталь": 60, "Трубная доска": 35, "Оборудование": 50},
}
# Г4: приварка труб к трубной доске — обварок/смену (не зависит от типа объекта)
WELD_ON_TUBESHEET = {
    "Ручная (РД / MMA)": 149,
    "Полуавтомат (MIG/MAG)": 90,
    "Автомат (орбитальная)": 130,
    "Лазер": 150,
    "Аргон TIG": 60,
}
K_MAT = {"Углеродистая сталь": 1.0, "Нержавейка": 1.25, "Дуплекс": 1.40, "Титан / цветной": 1.60}
K_POS = {"Нижнее": 1.0, "Вертикальное": 1.20, "Потолочное": 1.40, "Смешанное": 1.25}
K_ACC = {"Обычный": 1.0, "Стеснённый / ОЗП": 1.30, "Высота / леса": 1.15, "ОЗП + высота": 1.45}
K_OBJ = {"Труба": 1.0, "Ёмкость": 1.15, "Деталь": 1.10, "Трубная доска": 1.35, "Оборудование": 1.20}

HW = Decimal(12000) / Decimal(11) * Decimal(2)  # час сварщика
HM = Decimal(10000) / Decimal(11) * Decimal(2)  # час монтажника
SHIFT_H = Decimal(11)
K_IRV = Decimal("0.82")
WELDERS = Decimal(1)
FITTERS = Decimal(2)
SHIFTS_DAY = Decimal(1)
POST_SHIFT_COST = HW * WELDERS * SHIFT_H + HM * FITTERS * SHIFT_H  # 64000


def ceil_num(x: Decimal) -> Decimal:
    return Decimal(math.ceil(float(x)))


def expect(case: dict) -> dict:
    unit = case["unit"]
    method = case["method"]
    obj = case["obj"]
    qty = Decimal(str(case["qty"]))

    if unit == "Дюймы":
        norm = Decimal(INCH[method][obj])
    elif unit == "Стыки":
        # Для трубной доски — норма приварки (Г4), иначе таблица стыков
        if obj == "Трубная доска" or unit == "Трубный пучок":
            norm = Decimal(WELD_ON_TUBESHEET[method])
        else:
            norm = Decimal(JOINT[method][obj])
    elif unit == "Трубный пучок":
        norm = Decimal(WELD_ON_TUBESHEET[method])
    elif unit == "см шва":
        norm = Decimal(CM[method][obj])
    elif unit == "м шва":
        norm = Decimal(CM[method][obj]) / Decimal(100)
    else:
        raise ValueError(unit)

    qty = Decimal(str(case["qty"]))
    if unit == "Трубный пучок":
        qty = Decimal(str(case["qty"])) * Decimal(str(case.get("sides", 2)))

    k = (
        Decimal(str(K_MAT[case["mat"]]))
        * Decimal(str(K_POS[case["pos"]]))
        * Decimal(str(K_ACC[case["acc"]]))
    )
    # k объекта не применяем, если норма уже досковая (Г4)
    if not (obj == "Трубная доска" and unit in ("Стыки", "Трубный пучок")):
        k *= Decimal(str(K_OBJ[obj]))
    norm_eff = norm / k
    shifts = qty / norm_eff / K_IRV
    wh = shifts * WELDERS * SHIFT_H
    fh = shifts * FITTERS * SHIFT_H
    total_h = wh + fh
    cost = wh * HW + fh * HM
    days1 = ceil_num(shifts / SHIFTS_DAY)
    deadline = case.get("deadline")
    if deadline in (None, "", 0):
        posts = Decimal(1)
    else:
        posts = max(Decimal(1), ceil_num(days1 / Decimal(str(deadline))))
    people = posts * (WELDERS + FITTERS)
    days_n = ceil_num(days1 / posts) if posts else Decimal(0)

    return {
        "norm": float(norm),
        "shifts": float(shifts),
        "wh": float(wh),
        "fh": float(fh),
        "total_h": float(total_h),
        "cost": float(cost),
        "days1": float(days1),
        "posts": float(posts),
        "people": float(people),
        "days_n": float(days_n),
        "post_shift_cost": float(POST_SHIFT_COST),
    }


# 10 запросов — разные оси: единица, метод, объект, коэфф., срок
CASES = [
    {
        "id": 1,
        "name": "Труба 120″ полуавтомат, деньги, без срока",
        "obj": "Труба", "mat": "Углеродистая сталь", "pos": "Нижнее", "acc": "Обычный",
        "unit": "Дюймы", "qty": 120, "dn": 108, "method": "Полуавтомат (MIG/MAG)",
        "mode": "В деньгах", "deadline": None,
    },
    {
        "id": 2,
        "name": "24 стыка Ду57 полуавтомат (как CRM ~8/смену)",
        "obj": "Труба", "mat": "Углеродистая сталь", "pos": "Нижнее", "acc": "Обычный",
        "unit": "Стыки", "qty": 24, "dn": 57, "method": "Полуавтомат (MIG/MAG)",
        "mode": "В чел/часах", "deadline": None,
    },
    {
        "id": 3,
        "name": "Ёмкость 400 см шва, ручная, нержавейка",
        "obj": "Ёмкость", "mat": "Нержавейка", "pos": "Вертикальное", "acc": "Обычный",
        "unit": "см шва", "qty": 400, "dn": 0, "method": "Ручная (РД / MMA)",
        "mode": "В деньгах", "deadline": None,
    },
    {
        "id": 4,
        "name": "Трубная доска 8 м шва, аргон TIG, ОЗП",
        "obj": "Трубная доска", "mat": "Нержавейка", "pos": "Нижнее", "acc": "Стеснённый / ОЗП",
        "unit": "м шва", "qty": 8, "dn": 0, "method": "Аргон TIG",
        "mode": "В чел/часах", "deadline": None,
    },
    {
        "id": 5,
        "name": "Оборудование 200″ лазер, без срока",
        "obj": "Оборудование", "mat": "Углеродистая сталь", "pos": "Смешанное", "acc": "Высота / леса",
        "unit": "Дюймы", "qty": 200, "dn": 219, "method": "Лазер",
        "mode": "В деньгах", "deadline": None,
    },
    {
        "id": 6,
        "name": "Деталь 40 стыков автомат, срок 3 дня → посты",
        "obj": "Деталь", "mat": "Углеродистая сталь", "pos": "Нижнее", "acc": "Обычный",
        "unit": "Стыки", "qty": 40, "dn": 89, "method": "Автомат (орбитальная)",
        "mode": "Бригада под срок", "deadline": 3,
    },
    {
        "id": 7,
        "name": "Труба 60″ ручная, потолок + дуплекс — жёсткие коэфф.",
        "obj": "Труба", "mat": "Дуплекс", "pos": "Потолочное", "acc": "ОЗП + высота",
        "unit": "Дюймы", "qty": 60, "dn": 159, "method": "Ручная (РД / MMA)",
        "mode": "В деньгах", "deadline": None,
    },
    {
        "id": 8,
        "name": "Ёмкость 12 стыков TIG, срок 1 день (нужно много постов)",
        "obj": "Ёмкость", "mat": "Углеродистая сталь", "pos": "Нижнее", "acc": "Обычный",
        "unit": "Стыки", "qty": 12, "dn": 108, "method": "Аргон TIG",
        "mode": "Бригада под срок", "deadline": 1,
    },
    {
        "id": 9,
        "name": "Оборудование 1000 см шва полуавтомат",
        "obj": "Оборудование", "mat": "Углеродистая сталь", "pos": "Нижнее", "acc": "Обычный",
        "unit": "см шва", "qty": 1000, "dn": 0, "method": "Полуавтомат (MIG/MAG)",
        "mode": "В чел/часах", "deadline": None,
    },
    {
        "id": 10,
        "name": "Малый объём: 5″ автомат — меньше 1 смены, 1 пост",
        "obj": "Труба", "mat": "Углеродистая сталь", "pos": "Нижнее", "acc": "Обычный",
        "unit": "Дюймы", "qty": 5, "dn": 48, "method": "Автомат (орбитальная)",
        "mode": "Бригада под срок", "deadline": 10,
    },
]


def almost(a, b, rel=0.001, abs_tol=0.05):
    if a is None or b is None:
        return False
    return abs(a - b) <= max(abs_tol, rel * max(abs(a), abs(b), 1e-9))


def apply_case(ws_i, case):
    ws_i["C5"] = case["obj"]
    ws_i["C6"] = case["mat"]
    ws_i["C7"] = case["pos"]
    ws_i["C8"] = case["acc"]
    ws_i["C11"] = case["unit"]
    ws_i["C12"] = case["qty"]
    ws_i["C13"] = case["dn"] or 0
    ws_i["C19"] = case["method"]
    ws_i["C22"] = case["mode"]
    ws_i["C23"] = case["deadline"] if case["deadline"] else None
    ws_i["C24"] = f"Тест {case['id']}: {case['name'][:40]}"


def read_actual(ws_r):
    return {
        "norm": ws_r["C12"].value,
        "wh": ws_r["C18"].value,
        "fh": ws_r["C19"].value,
        "total_h": ws_r["C20"].value,
        "shifts": ws_r["C22"].value,
        "days1": ws_r["C23"].value,
        "posts": ws_r["C25"].value,
        "people": ws_r["C27"].value,
        "days_n": ws_r["C28"].value,
        "cost": ws_r["C30"].value,
    }


def main():
    # 1) экспертные ожидания (без Excel)
    print("=" * 72)
    print("ЭКСПЕРТНЫЙ ПЕРЕСЧЁТ (эталон)")
    print(f"Ставка пост·смена = {POST_SHIFT_COST} ₽  |  HW={HW}  HM={HM}")
    print("=" * 72)

    expected = {}
    for c in CASES:
        e = expect(c)
        expected[c["id"]] = e
        print(
            f"#{c['id']:02d} {c['name']}\n"
            f"    норма={e['norm']:.4g}  смены={e['shifts']:.4f}  "
            f"чел·ч={e['total_h']:.2f}  ₽={e['cost']:.0f}  "
            f"постов={e['posts']:.0f}  людей={e['people']:.0f}  дней={e['days_n']:.0f}"
        )

    # 2) прогон через Excel data_only требует recalc.
    #    Пишем значения ввода, сохраняем; считаем формулы сами через ту же модель
    #    И дополнительно сверяем формулы листа через data_only после Excel MCP —
    #    здесь: сверка эталон ↔ эталон-дубль по формулам openpyxl cached нет.
    #    Поэтому считаем «истину модели» и печатаем чек-лист для MCP-прогона.

    # Самопроверка инвариантов эталона
    print("\n" + "=" * 72)
    print("ИНВАРИАНТЫ ЭТАЛОНА")
    print("=" * 72)
    fails = 0
    for c in CASES:
        e = expected[c["id"]]
        # cost == shifts * 64000
        if not almost(e["cost"], e["shifts"] * float(POST_SHIFT_COST), rel=1e-9, abs_tol=0.01):
            print(f"FAIL #{c['id']}: cost != shifts*64000 ({e['cost']} vs {e['shifts']*float(POST_SHIFT_COST)})")
            fails += 1
        if not almost(e["total_h"], e["wh"] + e["fh"]):
            print(f"FAIL #{c['id']}: total_h")
            fails += 1
        if not almost(e["fh"], e["wh"] * 2):
            print(f"FAIL #{c['id']}: fitters != 2*welders hours")
            fails += 1
        if c["deadline"] in (None, "", 0) and e["posts"] != 1:
            print(f"FAIL #{c['id']}: без срока posts!=1")
            fails += 1
    if fails == 0:
        print("PASS: cost=смены×64000; монтаж=2×сварщик; без срока → 1 пост")

    # Запись сценариев в JSON для внешнего MCP-прогона + ручная матрица
    out = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tests\reports\WELD-CALC-10-CASES.json")
    import json
    payload = []
    for c in CASES:
        payload.append({"case": c, "expected": expected[c["id"]]})
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nЭталоны записаны: {out}")

    # Краткая таблица для сверки
    print("\n# | норма | смены | чел·ч | ₽ | постов | людей")
    for c in CASES:
        e = expected[c["id"]]
        print(
            f"{c['id']:2d} | {e['norm']:>7.2f} | {e['shifts']:>7.3f} | "
            f"{e['total_h']:>8.2f} | {e['cost']:>10.0f} | {e['posts']:>5.0f} | {c['name'][:42]}"
        )


if __name__ == "__main__":
    main()
