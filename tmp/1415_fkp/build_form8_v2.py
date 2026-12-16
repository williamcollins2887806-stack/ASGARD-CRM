# -*- coding: utf-8 -*-
"""Чистая Форма 8 для тендера 1415 (ФКП): формулы от детализации до итога."""
from __future__ import annotations

from pathlib import Path

import openpyxl

TEMPLATE = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\1415_fkp\Форма 8_шаблон.xlsx")
OUT = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\1415_fkp\out\1415_Форма_8_ФКП_исправленная.xlsx")
OUT.parent.mkdir(parents=True, exist_ok=True)

NR_PCT = 25
MARGIN_PCT = 10
VAT_PCT = 22

RATES = {
    "rp": 6875.0,       # 55 000 / 8
    "master": 6875.0,   # 55 000 / 8
    "welder": 10000.0,  # 80 000 / 8
    "fitter": 6875.0,   # 55 000 / 8
    "ndt": 9375.0,      # 75 000 / 8
    "hydro": 8125.0,    # 65 000 / 8
    "expert": 10625.0,  # 85 000 / 8
    "engineer": 8125.0, # 65 000 / 8
}

# Роли: (должность, чел., часов/день, дней, ключ ставки)
LABOR = {
    "Прил. 1": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 1, "rp"),
        ("Мастер (бригадир)", 1, 8, 1, "master"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "welder"),
        ("Слесарь-монтажник", 2, 8, 1, "fitter"),
    ],
    "Прил. 2": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 1, "rp"),
        ("Мастер (бригадир)", 1, 8, 1, "master"),
        ("Слесарь-монтажник", 1, 8, 1, "fitter"),
        ("Дефектоскопист (РК, ВИК, УЗК)", 1, 8, 1, "ndt"),
    ],
    "Прил. 3": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 1, "rp"),
        ("Мастер (бригадир)", 1, 8, 1, "master"),
        ("Инженер по сварке / технолог", 1, 8, 1, "engineer"),
    ],
    "Прил. 4.1": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 2, "rp"),
        ("Мастер (бригадир)", 1, 8, 2, "master"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 2, "welder"),
        ("Слесарь-монтажник", 2, 8, 2, "fitter"),
    ],
    "Прил. 4.2": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 1, "rp"),
        ("Мастер (бригадир)", 1, 8, 1, "master"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "welder"),
        ("Слесарь-монтажник", 2, 8, 1, "fitter"),
    ],
    "Прил. 4.3": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 1, "rp"),
        ("Мастер (бригадир)", 1, 8, 1, "master"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "welder"),
        ("Слесарь-монтажник", 2, 8, 1, "fitter"),
    ],
    "Прил. 4.4": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 1, "rp"),
        ("Мастер (бригадир)", 1, 8, 1, "master"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "welder"),
        ("Слесарь-монтажник", 2, 8, 1, "fitter"),
    ],
    "Прил. 4.5": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 1, "rp"),
        ("Мастер (бригадир)", 1, 8, 1, "master"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "welder"),
        ("Слесарь-монтажник", 2, 8, 1, "fitter"),
    ],
    "Прил. 5": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 2, "rp"),
        ("Мастер (бригадир)", 1, 8, 2, "master"),
        ("Дефектоскопист (РК, ВИК, УЗК)", 1, 8, 2, "ndt"),
        ("Специалист по гидроиспытаниям", 1, 8, 2, "hydro"),
    ],
    "Прил.6": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 2, "rp"),
        ("Мастер (бригадир)", 1, 8, 2, "master"),
        ("Слесарь-монтажник", 2, 8, 2, "fitter"),
    ],
    "Прил. 7": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 1, "rp"),
        ("Мастер (бригадир)", 1, 8, 1, "master"),
        ("Инженер по сварке / технолог", 1, 8, 1, "engineer"),
    ],
    "Прил. 8": [
        ("Руководитель работ (ИТР, РП)", 1, 8, 1, "rp"),
        ("Мастер (бригадир)", 1, 8, 1, "master"),
        ("Сварщик НАКС (группа НГДО)", 2, 8, 1, "welder"),
        ("Слесарь-монтажник", 2, 8, 1, "fitter"),
    ],
}

# Материалы: (наименование, ед., кол-во, цена за ед.)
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

# Оборудование: (наименование, ед., кол-во, цена)
EQUIPMENT = {
    "Прил. 5": [
        ("Рентгеновский аппарат портативный (амортизация 181,82 руб./час)", "час", 800, 181.82),
        ("Дефектоскоп ультразвуковой с преобразователями (45,45 руб./час)", "час", 600, 45.45),
        ("Комплект ВИК (лупа, шаблоны, эндоскоп) (20,20 руб./час)", "час", 400, 20.20),
        ("Насос высокого давления 1500 бар (аренда, 45 000 руб./сут)", "сут", 4, 45000),
        ("Фитинги и рукава 1500 бар (32,32 руб./час)", "час", 200, 32.32),
        ("Печь и индуктор термообработки (17,32 руб./час)", "час", 200, 17.32),
        ("Инверторы TIG/MIG (18,18 руб./час)", "час", 400, 18.18),
    ],
}

# Прочие расходы (на 1 комплекс/узел), без непредвиденных
OTHER = {
    "Прил. 1": [("Транспортировка персонала и МТР, перебазировка, ГСМ, погрузка/разгрузка", 769500)],
    "Прил. 2": [("Доставка проб в лабораторию, оформление протоколов", 100590)],
    "Прил. 3": [("Услуги связи, печать, согласование WPS", 126690)],
    "Прил. 4.1": [("Мобилизация бригады, суточные, проживание, транспорт", 244140)],
    "Прил. 4.2": [("Мобилизация бригады, суточные, проживание, транспорт", 122070)],
    "Прил. 4.3": [("Мобилизация бригады, суточные, проживание, транспорт", 122070)],
    "Прил. 4.4": [("Мобилизация бригады, суточные, проживание, транспорт", 165840)],
    "Прил. 4.5": [("Мобилизация бригады, суточные, проживание, транспорт", 54510)],
    "Прил. 5": [("Мобилизация бригады, суточные, проживание, транспорт, вода/энергия", 218040)],
    "Прил.6": [("Мобилизация бригады, суточные, проживание, утилизация отходов ЛКП", 152790)],
    "Прил. 7": [("Оформление и пересылка отчётов, связь", 100590)],
    "Прил. 8": [("Мобилизация бригады, суточные, проживание, транспорт", 256500)],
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


def main() -> None:
    wb = openpyxl.load_workbook(TEMPLATE)
    names = [n for n in wb.sheetnames if n.startswith("Прил.") and n != "Прил.А Расчет использ. обор."]

    for name in names:
        ws = wb[name]
        small = name in ("Прил. 3", "Прил. 7")
        lab_start, lab_total_row = (32, 35) if small else (34, 37)

        # --- Раздел 1 (ФОТ) ---
        rows = LABOR[name]
        for i, (role, cnt, hrs, days, key) in enumerate(rows):
            r = lab_start + i
            ws.cell(r, 1).value = i + 1
            ws.cell(r, 2).value = role
            ws.cell(r, 3).value = cnt
            ws.cell(r, 4).value = hrs
            ws.cell(r, 5).value = days
            ws.cell(r, 6).value = f"=C{r}*D{r}*E{r}"
            ws.cell(r, 7).value = RATES[key]
            ws.cell(r, 8).value = f"=F{r}*G{r}"
        for r in range(lab_start + len(rows), lab_total_row):
            for c in range(1, 9):
                ws.cell(r, c).value = None
        ws.cell(lab_total_row, 8).value = f"=SUM(H{lab_start}:H{lab_total_row - 1})"

        # --- Раздел 2 (материалы) ---
        mats = MATERIALS[name]
        if small:
            # у Прил. 3/7 нет раздела материалов — пропускаем
            mat_total_formula = "0"
        else:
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

        # --- Раздел 3 (оборудование) ---
        eqs = EQUIPMENT.get(name, [])
        if small:
            eq_total_formula = "0"
        else:
            # шаблон: 52..53, итог F54. Если строк больше 2 — пишем 52..58 и итог =SUM(F52:F58)
            for i, (item, unit, q, price) in enumerate(eqs):
                r = 52 + i
                ws.cell(r, 1).value = i + 1
                ws.cell(r, 2).value = item
                ws.cell(r, 3).value = unit
                ws.cell(r, 4).value = q
                ws.cell(r, 5).value = price
                ws.cell(r, 6).value = f"=D{r}*E{r}"
            end_row = 53 if len(eqs) <= 2 else 52 + len(eqs) - 1
            for r in range(52 + len(eqs), end_row + 1):
                for c in range(1, 7):
                    ws.cell(r, c).value = None
            # очистить строки, если их было больше
            for r in range(end_row + 1, 54):
                ws.cell(r, 2).value = None
                for c in range(1, 7):
                    ws.cell(r, c).value = None
            ws.cell(54, 6).value = f"=SUM(F52:F{end_row})"
            eq_total_formula = "F54"

        # --- Раздел 4 (субподряд = 0) ---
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

        # --- Раздел 5 (прочие) ---
        other_start = 51 if small else 69
        other_end = 54 if small else 72
        other_total_row = 55 if small else 73
        other_col = 7 if small else 7  # в обоих случаях колонка G (7), кроме Прил.1/8/J?
        # в шаблоне для Прил.1/2/4.1/4.2/4.3/4.4/4.5/5/6/8 итог в J73 (колонка 10)? проверим:
        # фактические шаблоны: Прил.1 J73; Прил.2 G73; Прил.3 G55; Прил.4.1 G73? — в шаблоне у всех, кроме Прил.1 и Прил.8, J73?
        # Определим по фактическому значению формулы в итоговой строке.
        final_cell = None
        for c in range(1, 15):
            v = ws.cell(other_total_row, c).value
            if isinstance(v, str) and v.upper().startswith("=SUM("):
                final_cell = c
                break
        if final_cell is None:
            final_cell = 10
        others = OTHER[name]
        for i, (item, amount) in enumerate(others):
            r = other_start + i
            ws.cell(r, 1).value = i + 1
            ws.cell(r, 2).value = item
            ws.cell(r, final_cell).value = amount
        # непредвиденные 5%
        r_unf = other_start + len(others)
        ws.cell(r_unf, 1).value = len(others) + 1
        ws.cell(r_unf, 2).value = "Непредвиденные расходы 5% от прямых затрат (ФОТ + НР + материалы + оборудование)"
        if small:
            base = f"(H{lab_total_row}+D15+D{sub_total_row})"
        else:
            base = f"(H{lab_total_row}+D15+D{mat_total_formula[1:]}+{eq_total_formula})"
        ws.cell(r_unf, final_cell).value = f"=ROUND({base}*0.05,2)"
        for r in range(r_unf + 1, other_end + 1):
            for c in range(1, 15):
                ws.cell(r, c).value = None
        ws.cell(other_total_row, final_cell).value = f"=SUM({openpyxl.utils.get_column_letter(final_cell)}{other_start}:{openpyxl.utils.get_column_letter(final_cell)}{other_end})"
        other_total_formula = f"{openpyxl.utils.get_column_letter(final_cell)}{other_total_row}"

        # --- Сводная таблица ---
        if small:
            ws["D13"].value = f"=H{lab_total_row}"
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
            ws["D13"].value = f"=H{lab_total_row}"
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
        suffix = " Опцион в соответствии с п. 3.2 ТЗ."
        wsm.cell(r, 8).value = item + suffix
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
