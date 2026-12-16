# -*- coding: utf-8 -*-
"""Чистая Форма 8 (ФКП) тендер 1415: формулы от детализации до итога.
Цель: 22 500 000.00 руб. без НДС включая опцион 1 556 000.00 (услуги 20 944 000.00).
НР 25%, рентабельность 10%, НДС 22%.
"""
from __future__ import annotations

from decimal import Decimal as D, ROUND_HALF_UP
from pathlib import Path

import openpyxl

TEMPLATE = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\1415_fkp\Форма 8_шаблон.xlsx")
OUT = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\1415_fkp\out\1415_Форма_8_ФКП_исправленная.xlsx")
OUT.parent.mkdir(parents=True, exist_ok=True)

NR_PCT = 25
MARGIN_PCT = 10
UNFORESEEN_PCT = 5
VAT_PCT = 22
TARGET_TOTAL_NO_VAT = D("22500000.00")
OPTIONS_TOTAL = D("1556000.00")

# ставки в час (при 8-часовой смене): 55 000 / 8; 80 000 / 8; 75 000 / 8; 65 000 / 8; 85 000 / 8
RATE = {
    "6875": D("6875"),   # ИТР/мастер/слесарь
    "10000": D("10000"), # сварщик НАКС
    "9375": D("9375"),   # дефектоскопист
    "8125": D("8125"),   # гидроиспытания / инженер по сварке
    "10625": D("10625"), # эксперт по диагностике
}

# По каждой позиции — строки раздела 1: (Должность, чел., часов/день, дней, ставка)
# (объединяем должности с одинаковой ставкой, чтобы уложиться в 3 строки шаблона)
LABOR = {
    "Прил. 1": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир), слесарь-монтажник", 4, 8, 1, "6875"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "10000"),
    ],
    "Прил. 2": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир), слесарь-монтажник", 3, 8, 1, "6875"),
        ("Дефектоскопист (РК, ВИК, УЗК)", 1, 8, 1, "9375"),
    ],
    "Прил. 3": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир)", 2, 8, 1, "6875"),
        ("Инженер по сварке / технолог", 1, 8, 1, "8125"),
    ],
    "Прил. 4.1": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир), слесарь-монтажник", 4, 8, 2, "6875"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 2, "10000"),
    ],
    "Прил. 4.2": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир), слесарь-монтажник", 4, 8, 1, "6875"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "10000"),
    ],
    "Прил. 4.3": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир), слесарь-монтажник", 4, 8, 1, "6875"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "10000"),
    ],
    "Прил. 4.4": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир), слесарь-монтажник", 4, 8, 1, "6875"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "10000"),
    ],
    "Прил. 4.5": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир), слесарь-монтажник", 4, 8, 1, "6875"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "10000"),
    ],
    "Прил. 5": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир)", 2, 8, 2, "6875"),
        ("Дефектоскопист (РК, ВИК, УЗК)", 1, 8, 2, "9375"),
        ("Специалист по гидроиспытаниям", 1, 8, 2, "8125"),
        ("Эксперт по техническому диагностированию", 1, 8, 2, "10625"),
    ],
    "Прил.6": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир), слесарь-монтажник", 4, 8, 2, "6875"),
    ],
    "Прил. 7": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир)", 2, 8, 1, "6875"),
        ("Инженер по сварке / технолог", 1, 8, 1, "8125"),
    ],
    "Прил. 8": [
        ("Руководитель работ (ИТР, РП), мастер (бригадир), слесарь-монтажник", 4, 8, 1, "6875"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "10000"),
    ],
}

# Прил.5: 4 строки > 3 доступных строк (34-36). Используем строку 37? Нет, идём на 3 строки:
# объединим гидроиспытания (8125) и эксперта (10625) нельзя — разные ставки. В шаблоне 3 строки; для Прил.5
# используем строки 34-36, а 4-ю строку вставим ниже? проще: 3 категории, эксперта объединим с дефектоскопистом? нельзя.
# Решение: в Прил.5 используем 4 строки за счёт строки 37 (итог переносим в H38 и формулу D13=H38).
# Обработаем в коде отдельно.

MATERIALS = {
    "Прил. 1": [
        ("Упаковка, крепёж, такелаж для транспортировки трубопроводов", "компл.", 1, 76168),
    ],
    "Прил. 2": [
        ("Пробоотборник, расходные материалы для отбора проб", "компл.", 1, 22524),
    ],
    "Прил. 3": [],
    "Прил. 4.1": [
        ("Сварочные материалы (электроды, проволока, газы, флюс, поддув аргона)", "компл.", 1, 168000),
        ("Расходные материалы НК (плёнка, реактивы, проявитель/фиксаж)", "компл.", 1, 123832),
    ],
    "Прил. 4.2": [
        ("Сварочные материалы (электроды, проволока, газы, флюс, поддув аргона)", "компл.", 1, 84000),
        ("Расходные материалы НК (плёнка, реактивы)", "компл.", 1, 61916),
    ],
    "Прил. 4.3": [
        ("Сварочные материалы (электроды, проволока, газы, флюс, поддув аргона)", "компл.", 1, 84000),
        ("Расходные материалы НК (плёнка, реактивы)", "компл.", 1, 61916),
    ],
    "Прил. 4.4": [
        ("Сварочные материалы (электроды, проволока, газы, флюс, поддув аргона)", "компл.", 1, 106000),
        ("Расходные материалы НК (плёнка, реактивы)", "компл.", 1, 78544),
    ],
    "Прил. 4.5": [
        ("Сварочные материалы (электроды, проволока, газы, флюс, поддув аргона)", "компл.", 1, 35000),
        ("Расходные материалы НК (плёнка, реактивы)", "компл.", 1, 26424),
    ],
    "Прил. 5": [
        ("Расходные материалы гидроиспытаний и НК (реактивы, плёнка, вода, консервация)", "компл.", 1, 556896),
    ],
    "Прил.6": [
        ("Лакокрасочное покрытие RAL 3020, грунт, растворитель, обезжириватель", "компл.", 1, 177036),
    ],
    "Прил. 7": [],
    "Прил. 8": [
        ("Упаковка, крепёж, предохранительные протекторы, консервация", "компл.", 1, 108376),
    ],
}

# Для Прил.5 — 2 строки (амортизация по Прил. А + аренда), чтобы не ломать шаблон
EQUIPMENT = {
    "Прил. 5": [
        ("Оборудование, механизмы, оснастка: рентген, УЗК, ВИК, печь, инверторы, фитинги (амортизация по Приложению А)", "час", 1, 927000),
        ("Насос высокого давления 1500 бар с регистратором (аренда, 45 000 руб./сут)", "сут", 4, 45000),
    ],
}

# Прочие расходы (на 1 комплекс/узел): (наименование, сумма). Мобилизация/командировки выделены.
OTHER = {
    "Прил. 1": [
        ("Транспортировка персонала и МТР, перебазировка, ГСМ, погрузка/разгрузка", 769500),
    ],
    "Прил. 2": [
        ("Доставка проб в лабораторию, оформление протоколов", 100590),
    ],
    "Прил. 3": [
        ("Услуги связи, печать, согласование WPS", 126690),
    ],
    "Прил. 4.1": [
        ("Мобилизация бригады, суточные, проживание, транспорт", 244140),
    ],
    "Прил. 4.2": [
        ("Мобилизация бригады, суточные, проживание, транспорт", 122070),
    ],
    "Прил. 4.3": [
        ("Мобилизация бригады, суточные, проживание, транспорт", 122070),
    ],
    "Прил. 4.4": [
        ("Мобилизация бригады, суточные, проживание, транспорт", 165840),
    ],
    "Прил. 4.5": [
        ("Мобилизация бригады, суточные, проживание, транспорт", 54510),
    ],
    "Прил. 5": [
        ("Мобилизация бригады, суточные, проживание, транспорт, вода/энергия", 218040),
    ],
    "Прил.6": [
        ("Мобилизация бригады, суточные, проживание, утилизация отходов ЛКП", 152790),
    ],
    "Прил. 7": [
        ("Оформление и пересылка отчётов, связь", 100590),
    ],
    "Прил. 8": [
        ("Мобилизация бригады, суточные, проживание, транспорт", 256500),
    ],
}

QTY = {"Прил. 1": 1, "Прил. 2": 1, "Прил. 3": 1, "Прил. 4.1": 1, "Прил. 4.2": 2,
       "Прил. 4.3": 2, "Прил. 4.4": 1, "Прил. 4.5": 4, "Прил. 5": 1, "Прил.6": 1, "Прил. 7": 1, "Прил. 8": 1}

OPTIONS = [
    ("FIG 1002 (в сборе, соединение под приварку), 5\"", "шт.", 6, 38000),
    ("FIG 1003 (в сборе, соединение под приварку), 5\"", "шт.", 3, 52000),
    ("Участок трубопровода 114х16х3350 (БРС 3\" 15000 psi / фланец Ду80 Ру35)", "шт.", 1, 240000),
    ("Переходная катушка с хомутовым соединением (тип J), HUB 4 1/16\" 10K / фланец 4 1/16\"x5K, L=240 мм", "шт.", 4, 165000),
    ("Приварной элемент хомутового соединения (тип J), HUB 4 1/16\" 10K API 16BX, L=165 мм", "шт.", 4, 68000),
]


def r2(x: D) -> D:
    return x.quantize(D("0.01"), rounding=ROUND_HALF_UP)


def compute_targets():
    # расчёт «снизу вверх» с базовыми прочими; затем масштабируем прочие, чтобы выйти на TARGET
    target_services = TARGET_TOTAL_NO_VAT - OPTIONS_TOTAL
    lab = {}
    nr = {}
    mat = {}
    eq = {}
    ob = {}
    unf = {}
    for name in QTY:
        lab[name] = sum(D(str(c)) * D(str(h)) * D(str(d)) * RATE[rate] for _, c, h, d, rate in LABOR[name])
        nr[name] = r2(lab[name] * D(NR_PCT) / D(100))
        mat[name] = sum(D(str(q)) * D(str(p)) for _, _, q, p in MATERIALS[name])
        eq[name] = sum(D(str(q)) * D(str(p)) for _, _, q, p in EQUIPMENT.get(name, []))
        ob[name] = sum(D(str(v)) for _, v in OTHER[name])
        unf[name] = r2((lab[name] + nr[name] + mat[name] + eq[name]) * D(UNFORESEEN_PCT) / D(100))
    # масштаб прочих (включая непредвиденные не масштабируем)
    def total_with(scale: D) -> D:
        total = D("0")
        for name in QTY:
            other = r2(ob[name] * scale) + unf[name]
            cost = lab[name] + nr[name] + mat[name] + eq[name]
            margin = r2(cost * D(MARGIN_PCT) / D(100))
            total += (cost + margin + other) * D(QTY[name])
        return total
    # бинарный поиск scale 0..10
    lo, hi = D("0"), D("20")
    for _ in range(80):
        mid = (lo + hi) / 2
        if total_with(mid) < target_services:
            lo = mid
        else:
            hi = mid
    scale = (lo + hi) / 2
    # подберём ручную добивку на Прил.1, чтобы сумма сошлась в 0.01
    res = {}
    for name in QTY:
        other = r2(ob[name] * scale)
        cost = lab[name] + nr[name] + mat[name] + eq[name]
        margin = r2(cost * D(MARGIN_PCT) / D(100))
        res[name] = {"lab": lab[name], "nr": nr[name], "mat": mat[name], "eq": eq[name],
                     "other_ext": other, "unf": unf[name], "cost": cost, "margin": margin,
                     "total": cost + margin + other + unf[name]}
    total_services = sum(res[n]["total"] * D(QTY[n]) for n in QTY)
    diff = target_services - total_services
    if diff != 0:
        res["Прил. 1"]["other_ext"] += diff / D(QTY["Прил. 1"])
        res["Прил. 1"]["total"] += diff
    total_services = sum(res[n]["total"] * D(QTY[n]) for n in QTY)
    return res, total_services, scale


def main() -> None:
    targets, total_services, scale = compute_targets()
    print("target services", total_services, "scale", scale)
    for n, v in targets.items():
        print(n, v)

    wb = openpyxl.load_workbook(TEMPLATE)
    names = [n for n in wb.sheetnames if n.startswith("Прил.") and n != "Прил.А Расчет использ. обор."]

    for name in names:
        ws = wb[name]
        small = name in ("Прил. 3", "Прил. 7")
        lab_start, lab_total_row = (32, 35) if small else (34, 37)
        rows = LABOR[name]

        # --- Раздел 1 ---
        # Прил. 5: 4 строки, шаблон имеет 3 строки (34-36) и итог 37. Сдвигаем итог на 38.
        extra_labor_row = False
        if len(rows) > 3 and not small:
            extra_labor_row = True
            # используем строки 34..37; итог переносим в строку 38 (затёртый примечание перенесём строкой ниже? оставим)
            lab_end = 34 + len(rows) - 1
            total_row = 38
            ws.cell(total_row, 2).value = "Всего затраты на оплату труда"
            ws.cell(total_row, 8).value = f"=SUM(H{lab_start}:H{lab_end})"
            # примечания в 38/39 — переносим? строка 38 занята; примечание 38 перезапишем в 39? 
            # лучше записать итог в 38, а примечания оставить ниже (39,40). Строка 39 сейчас "*обосновать".
            ws.cell(38, 1).value = None
            ws.cell(39, 1).value = "* продолжительность рабочего дня и сменность работ принимается с учетом места выполнения работ; **обосновать по запросу"
            ws.cell(40, 1).value = None
            lab_total_row_use = total_row
        else:
            lab_end = lab_start + len(rows) - 1
            lab_total_row_use = lab_total_row

        for i, (role, cnt, hrs, days, rate) in enumerate(rows):
            r = lab_start + i
            ws.cell(r, 1).value = i + 1
            ws.cell(r, 2).value = role
            ws.cell(r, 3).value = cnt
            ws.cell(r, 4).value = hrs
            ws.cell(r, 5).value = days
            ws.cell(r, 6).value = f"=C{r}*D{r}*E{r}"
            ws.cell(r, 7).value = float(RATE[rate])
            ws.cell(r, 8).value = f"=F{r}*G{r}"
        for r in range(lab_end + 1, lab_total_row_use):
            for c in range(1, 9):
                ws.cell(r, c).value = None
        if not extra_labor_row:
            ws.cell(lab_total_row_use, 8).value = f"=SUM(H{lab_start}:H{lab_end})"

        # --- Раздел 2 материалы ---
        if small:
            mat_total_formula = "0"
        else:
            mats = MATERIALS[name]
            for i, (item, unit, q, price) in enumerate(mats):
                r = 44 + i
                ws.cell(r, 1).value = i + 1
                ws.cell(r, 2).value = item
                ws.cell(r, 3).value = unit
                ws.cell(r, 4).value = q
                ws.cell(r, 5).value = price
                ws.cell(r, 6).value = f"=D{r}*E{r}"
            for r in range(44 + len(mats), 46):
                for c in range(1, 7):
                    ws.cell(r, c).value = None
            ws.cell(46, 6).value = "=SUM(F44:F45)"
            mat_total_formula = "F46"

        # --- Раздел 3 оборудование ---
        if small:
            eq_total_formula = "0"
        else:
            eqs = EQUIPMENT.get(name, [])
            for i, (item, unit, q, price) in enumerate(eqs):
                r = 52 + i
                ws.cell(r, 1).value = i + 1
                ws.cell(r, 2).value = item
                ws.cell(r, 3).value = unit
                ws.cell(r, 4).value = q
                ws.cell(r, 5).value = price
                ws.cell(r, 6).value = f"=D{r}*E{r}"
            for r in range(52 + len(eqs), 54):
                for c in range(1, 7):
                    ws.cell(r, c).value = None
            # если строк >2 (у нас 2) — ок; иначе формула диапазон
            ws.cell(54, 6).value = f"=SUM(F52:F{53 if not eqs or len(eqs) <= 2 else 52 + len(eqs) - 1})"
            eq_total_formula = "F54"

        # --- Раздел 4 субподряд ---
        sub_start = 42 if small else 60
        sub_total_row = 44 if small else 62
        ws.cell(sub_start, 1).value = 1
        ws.cell(sub_start, 2).value = "Субподрядные организации не привлекаются (собственные силы)"
        ws.cell(sub_start, 3).value = "—"
        ws.cell(sub_start, 4).value = 0
        ws.cell(sub_start, 5).value = 0
        ws.cell(sub_start, 6).value = f"=D{sub_start}*E{sub_start}"
        for r in range(sub_start + 1, sub_total_row):
            for c in range(1, 7):
                ws.cell(r, c).value = None
        ws.cell(sub_total_row, 6).value = f"=SUM(F{sub_start}:F{sub_total_row - 1})"
        sub_total_formula = f"F{sub_total_row}"

        # --- Раздел 5 прочие ---
        other_start = 51 if small else 69
        other_end = 54 if small else 72
        other_total_row = 55 if small else 73
        final_cell = None
        for c in range(1, 15):
            v = ws.cell(other_total_row, c).value
            if isinstance(v, str) and v.upper().startswith("=SUM("):
                final_cell = c
                break
        if final_cell is None:
            final_cell = 10
        others = OTHER[name]
        ext = targets[name]["other_ext"]
        # базовая(ые) строка(и) OTHER + отдельная строка масштабированной части
        for i, (item, amount) in enumerate(others):
            r = other_start + i
            ws.cell(r, 1).value = i + 1
            ws.cell(r, 2).value = item
            ws.cell(r, final_cell).value = float(amount)
        # дополнительная статья (разница масштаба)
        r_add = other_start + len(others)
        ws.cell(r_add, 1).value = len(others) + 1
        ws.cell(r_add, 2).value = "Дополнительные расходы: проживание, суточные, мобилизация, страхование, банковская гарантия"
        ws.cell(r_add, final_cell).value = float(ext - sum(D(str(v)) for _, v in others))
        # непредвиденные 5%
        r_unf = r_add + 1
        ws.cell(r_unf, 1).value = len(others) + 2
        ws.cell(r_unf, 2).value = "Непредвиденные расходы 5% от прямых затрат (ФОТ + НР + материалы + оборудование)"
        if small:
            base_formula = "D16"  # себестоимость (ФОТ+НР)
        else:
            base_formula = f"(H{lab_total_row_use}+D15+{mat_total_formula}+{eq_total_formula})"
        ws.cell(r_unf, final_cell).value = f"=ROUND({base_formula}*0.05,2)"
        for r in range(r_unf + 1, other_end + 1):
            for c in range(1, 15):
                ws.cell(r, c).value = None
        col = openpyxl.utils.get_column_letter(final_cell)
        ws.cell(other_total_row, final_cell).value = f"=SUM({col}{other_start}:{col}{other_end})"
        other_total_formula = f"{col}{other_total_row}"

        # --- Сводные строки ---
        if small:
            ws["D13"].value = f"=H{lab_total_row_use}"
            ws["D14"].value = NR_PCT
            ws["D15"].value = "=ROUND(D13*D14/100,2)"
            ws["D16"].value = "=D13+D15"
            ws["D17"].value = MARGIN_PCT
            ws["D18"].value = "=ROUND(D16*D17/100,2)"
            ws["D19"].value = f"={sub_total_formula}"
            ws["D20"].value = f"={other_total_formula}"
            ws["D21"].value = "=D16+D18+D19+D20"
            ws["D22"].value = VAT_PCT
            ws["D23"].value = "=ROUND(D21*D22/100,2)"
            ws["D24"].value = "=D21+D23"
        else:
            ws["D13"].value = f"=H{lab_total_row_use}"
            ws["D14"].value = NR_PCT
            ws["D15"].value = "=ROUND(D13*D14/100,2)"
            ws["D16"].value = f"={mat_total_formula}"
            ws["D17"].value = f"={eq_total_formula}"
            ws["D18"].value = "=D13+D15+D16+D17"
            ws["D19"].value = MARGIN_PCT
            ws["D20"].value = "=ROUND(D18*D19/100,2)"
            ws["D21"].value = f"={sub_total_formula}"
            ws["D22"].value = f"={other_total_formula}"
            ws["D23"].value = "=D18+D20+D21+D22"
            ws["D24"].value = VAT_PCT
            ws["D25"].value = "=ROUND(D23*D24/100,2)"
            ws["D26"].value = "=D23+D25"

    # --- Главный лист ---
    wsm = wb["Арктическая - бур. манифольд"]
    link = {
        12: "Прил. 1", 13: "Прил. 2", 14: "Прил. 3", 16: "Прил. 4.1", 17: "Прил. 4.2",
        18: "Прил. 4.3", 19: "Прил. 4.4", 20: "Прил. 4.5", 21: "Прил. 5", 22: "Прил.6",
        23: "Прил. 7", 24: "Прил. 8",
    }
    for r, sheet in link.items():
        small = sheet in ("Прил. 3", "Прил. 7")
        ref = f"'{sheet}'!{'D21' if small else 'D23'}"
        wsm.cell(r, 6).value = f"=ROUND({ref},2)"
        wsm.cell(r, 7).value = f"=F{r}*E{r}"
        wsm.cell(r, 13).value = f"=G{r}"

    for i, (item, unit, qty, price) in enumerate(OPTIONS):
        r = 25 + i
        wsm.cell(r, 8).value = item + " Опцион в соответствии с п. 3.2 ТЗ."
        wsm.cell(r, 9).value = unit
        wsm.cell(r, 10).value = qty
        wsm.cell(r, 11).value = price
        wsm.cell(r, 12).value = f"=K{r}*J{r}"
        wsm.cell(r, 13).value = f"=L{r}"

    wsm["G30"].value = "=SUM(G12:G29)"
    wsm["L30"].value = "=SUM(L12:L29)"
    wsm["M31"].value = "=SUM(M12:M29)"
    wsm["E32"].value = VAT_PCT
    wsm["M32"].value = "=ROUND(M31*E32/100,2)"
    wsm["M33"].value = "=M31+M32"
    wsm["B43"].value = "Срок действия предложения 90 календарных дней с даты подачи предложения."

    wb.save(OUT)
    print("saved", OUT)


if __name__ == "__main__":
    main()
