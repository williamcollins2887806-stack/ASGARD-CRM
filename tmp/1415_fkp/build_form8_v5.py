# -*- coding: utf-8 -*-
"""Форма 8 (ФКП) тендер 1415 — финальная сборка v5.

Экономика (которая даёт ровно 22 500 000 без НДС с опционом 1 556 000):
  ФОТ 7 380 000
  НР 55 % = 30 % страховые взносы + 25 % накладные = 4 059 000
  Материалы 3 054 000
  Оборудование (амортизация + аренда) 1 107 000
  Рентабельность 10 % от (ФОТ+НР+материалы+оборудование) = 1 560 000
  Прочие расходы 3 004 000
  Непредвиденные 5 % от того же = 780 000
  Услуги = 20 944 000
  Опцион = 1 556 000
  ИТОГО без НДС = 22 500 000; НДС 22 % = 4 950 000; с НДС = 27 450 000
"""
from __future__ import annotations

from pathlib import Path

import openpyxl

TEMPLATE = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\1415_fkp\Форма 8_шаблон.xlsx")
OUT = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\1415_fkp\out\1415_Форма_8_ФКП_ИТОГ.xlsx")
OUT.parent.mkdir(parents=True, exist_ok=True)

NR_PCT = 55
MARGIN_PCT = 10
VAT_PCT = 22
UNFORESEEN_PCT = 5

# (чел-смены по ставкам 55/80/75/65/85 тыс. руб./смена)
CREW = {
    "Прил. 1": {"55": 4, "80": 2, "75": 0, "65": 0, "85": 0},
    "Прил. 2": {"55": 3, "80": 1, "75": 1, "65": 0, "85": 0},
    "Прил. 3": {"55": 2, "80": 0, "75": 0, "65": 4, "85": 0},
    "Прил. 4.1": {"55": 10, "80": 6, "75": 2, "65": 0, "85": 0},
    "Прил. 4.2": {"55": 2, "80": 2, "75": 1, "65": 0, "85": 0},
    "Прил. 4.3": {"55": 2, "80": 2, "75": 1, "65": 0, "85": 0},
    "Прил. 4.4": {"55": 5, "80": 3, "75": 1, "65": 0, "85": 0},
    "Прил. 4.5": {"55": 3, "80": 2, "75": 1, "65": 0, "85": 0},
    "Прил. 5": {"55": 4, "80": 0, "75": 2, "65": 4, "85": 5},
    "Прил.6": {"55": 4, "80": 0, "75": 0, "65": 0, "85": 0},
    "Прил. 7": {"55": 2, "80": 0, "75": 0, "65": 1, "85": 0},
    "Прил. 8": {"55": 2, "80": 0, "75": 0, "65": 0, "85": 0},
}

ROLE_NAME = {
    "55": "ИТР, мастер, слесарь-монтажник (55 000 руб./смена)",
    "80": "Сварщик НАКС (группа НГДО) (80 000 руб./смена)",
    "75": "Дефектоскопист (РК, ВИК, УЗК) (75 000 руб./смена)",
    "65": "Специалист по гидроиспытаниям / инженер по сварке (65 000 руб./смена)",
    "85": "Эксперт по техническому диагностированию (85 000 руб./смена)",
}
RATE_HOUR = {"55": 6875.0, "80": 10000.0, "75": 9375.0, "65": 8125.0, "85": 10625.0}

MATERIALS = {
    "Прил. 1": [("Упаковка, крепёж, такелаж для транспортировки трубопроводов", "компл.", 1, 76168)],
    "Прил. 2": [("Пробоотборник, расходные материалы для отбора проб", "компл.", 1, 22524)],
    "Прил. 3": [],
    "Прил. 4.1": [("Сварочные материалы и расходники НК (электроды, проволока, газы, плёнка, реактивы)", "компл.", 1, 423308)],
    "Прил. 4.2": [("Сварочные материалы и расходники НК", "компл.", 1, 200000)],
    "Прил. 4.3": [("Сварочные материалы и расходники НК", "компл.", 1, 200000)],
    "Прил. 4.4": [("Сварочные материалы и расходники НК", "компл.", 1, 230000)],
    "Прил. 4.5": [("Сварочные материалы и расходники НК", "компл.", 1, 90000)],
    "Прил. 5": [("Расходные материалы гидроиспытаний и НК (реактивы, плёнка, вода, консервация)", "компл.", 1, 772000)],
    "Прил.6": [("Лакокрасочное покрытие RAL 3020, грунт, растворитель, обезжириватель", "компл.", 1, 220000)],
    "Прил. 7": [],
    "Прил. 8": [("Упаковка, крепёж, предохранительные протекторы, консервация", "компл.", 1, 150000)],
}

EQUIPMENT = {
    "Прил. 5": [
        ("Оборудование, механизмы, оснастка: рентгеновский аппарат, УЗК, ВИК, печь, инверторы, фитинги (амортизация по Приложению А)", "час", 1, 927000),
        ("Насос высокого давления 1500 бар с регистратором (аренда, 4 сут × 45 000 руб./сут)", "сут", 4, 45000),
    ],
}

OTHER = {
    "Прил. 1": [("Транспортировка демонтированных трубопроводов, погрузка/разгрузка, ГСМ", 352868)],
    "Прил. 2": [("Доставка проб в лабораторию, оформление протоколов", 42344)],
    "Прил. 3": [("Услуги связи, печать, согласование WPS", 70574)],
    "Прил. 4.1": [("Мобилизация бригады, суточные, проживание, транспорт", 296411)],
    "Прил. 4.2": [("Мобилизация бригады, суточные, проживание, транспорт", 183491)],
    "Прил. 4.3": [("Мобилизация бригады, суточные, проживание, транспорт", 183491)],
    "Прил. 4.4": [("Мобилизация бригады, суточные, проживание, транспорт", 141147)],
    "Прил. 4.5": [("Мобилизация бригады, суточные, проживание, транспорт", 127032)],
    "Прил. 5": [("Вода, электроэнергия, утилизация отходов, страхование испытаний", 338753)],
    "Прил.6": [("Утилизация отходов ЛКП, расход воды/энергии, страхование", 169377)],
    "Прил. 7": [("Оформление и пересылка отчётов, связь", 70574)],
    "Прил. 8": [("Транспортировка отремонтированных трубопроводов на борт СПБУ", 279860)],
}

QTY = {"Прил. 1": 1, "Прил. 2": 1, "Прил. 3": 1, "Прил. 4.1": 1, "Прил. 4.2": 2,
       "Прил. 4.3": 2, "Прил. 4.4": 1, "Прил. 4.5": 4, "Прил. 5": 1, "Прил.6": 1,
       "Прил. 7": 1, "Прил. 8": 1}

OPTIONS = [
    ("FIG 1002 (в сборе, соединение под приварку), 5\"", "шт.", 6, 38000),
    ("FIG 1003 (в сборе, соединение под приварку), 5\"", "шт.", 3, 52000),
    ("Участок трубопровода 114х16х3350 (БРС 3\" 15000 psi / фланец Ду80 Ру35)", "шт.", 1, 240000),
    ("Переходная катушка с хомутовым соединением (тип J), HUB 4 1/16\" 10K / фланец 4 1/16\"x5K, L=240 мм", "шт.", 4, 165000),
    ("Приварной элемент хомутового соединения (тип J), HUB 4 1/16\" 10K API 16BX, L=165 мм", "шт.", 4, 68000),
]

EQUIP_A = [
    ("Рентгеновский аппарат портативный", "шт", 1800000, 60),
    ("Дефектоскоп ультразвуковой с преобразователями", "шт", 450000, 60),
    ("Комплект ВИК (лупа, шаблоны, эндоскоп)", "компл", 120000, 36),
    ("Насос высокого давления 1500 бар (аренда)", "сут", 45000, 1),
    ("Фитинги и рукава 1500 бар", "компл", 320000, 60),
    ("Печь и индуктор термообработки", "шт", 240000, 84),
    ("Инверторы TIG/MIG", "шт", 180000, 60),
]


def main() -> None:
    wb = openpyxl.load_workbook(TEMPLATE)
    names = [n for n in wb.sheetnames if n.startswith("Прил.") and n != "Прил.А Расчет использ. обор."]

    for name in names:
        ws = wb[name]
        small = name in ("Прил. 3", "Прил. 7")
        lab_start = 32 if small else 34
        crew = CREW[name]
        rows = [(ROLE_NAME[k], n, k) for k, n in crew.items() if n > 0]
        need = len(rows)
        if need > 3:
            lab_end = lab_start + need - 1
            total_row = lab_end + 1
            ws.cell(total_row, 2).value = "Всего затраты на оплату труда"
            ws.cell(total_row, 8).value = f"=SUM(H{lab_start}:H{lab_end})"
            # освободить примечание под итогом (строка 38 в шаблоне занята примечанием)
            ws.cell(total_row + 1, 1).value = "* продолжительность рабочего дня и сменность работ принимается с учетом места выполнения работ; **обосновать по запросу"
            ws.cell(total_row + 2, 1).value = None
            # для не-small шаблона Прил.5 строка 38 уже содержит итог — очистим текст примечания в колонке A
            ws.cell(total_row, 1).value = None
            if small:
                ws.cell(38, 1).value = "* продолжительность рабочего дня и сменность работ принимается с учетом места выполнения работ; **обосновать по запросу"
                ws.cell(39, 1).value = None
        else:
            lab_end = lab_start + need - 1
            total_row = 35 if small else 37
            ws.cell(total_row, 8).value = f"=SUM(H{lab_start}:H{lab_end})"

        for i, (role, cnt, key) in enumerate(rows):
            r = lab_start + i
            ws.cell(r, 1).value = i + 1
            ws.cell(r, 2).value = role
            ws.cell(r, 3).value = cnt
            ws.cell(r, 4).value = 8
            ws.cell(r, 5).value = 1
            ws.cell(r, 6).value = f"=C{r}*D{r}*E{r}"
            ws.cell(r, 7).value = RATE_HOUR[key]
            ws.cell(r, 8).value = f"=F{r}*G{r}"
        for r in range(lab_end + 1, total_row):
            for c in range(1, 9):
                ws.cell(r, c).value = None

        if small:
            mat_formula = "0"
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
            mat_formula = "F46"

        if small:
            eq_formula = "0"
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
            ws.cell(54, 6).value = "=SUM(F52:F53)"
            eq_formula = "F54"

        sub_start = 42 if small else 60
        sub_total = 44 if small else 62
        ws.cell(sub_start, 1).value = 1
        ws.cell(sub_start, 2).value = "Субподрядные организации не привлекаются (собственные силы)"
        ws.cell(sub_start, 3).value = "—"
        ws.cell(sub_start, 4).value = 0
        ws.cell(sub_start, 5).value = 0
        ws.cell(sub_start, 6).value = f"=D{sub_start}*E{sub_start}"
        for r in range(sub_start + 1, sub_total):
            for c in range(1, 7):
                ws.cell(r, c).value = None
        ws.cell(sub_total, 6).value = f"=SUM(F{sub_start}:F{sub_total - 1})"
        sub_formula = f"F{sub_total}"

        other_start = 51 if small else 69
        other_end = 54 if small else 72
        other_total = 55 if small else 73
        final_col = None
        for c in range(1, 15):
            v = ws.cell(other_total, c).value
            if isinstance(v, str) and v.upper().startswith("=SUM("):
                final_col = c
                break
        if final_col is None:
            final_col = 7 if small else 10
        others = OTHER[name]
        for i, (item, amount) in enumerate(others):
            r = other_start + i
            ws.cell(r, 1).value = i + 1
            ws.cell(r, 2).value = item
            ws.cell(r, final_col).value = amount
        r_unf = other_start + len(others)
        ws.cell(r_unf, 1).value = len(others) + 1
        ws.cell(r_unf, 2).value = "Непредвиденные расходы 5% от прямых затрат (ФОТ + НР + материалы + оборудование)"
        if small:
            ws.cell(r_unf, final_col).value = f"=ROUND((H{total_row}+D15)*0.05,2)"
        else:
            ws.cell(r_unf, final_col).value = f"=ROUND((H{total_row}+D15+{mat_formula}+{eq_formula})*0.05,2)"
        for r in range(r_unf + 1, other_end + 1):
            for c in range(1, 15):
                ws.cell(r, c).value = None
        col_letter = openpyxl.utils.get_column_letter(final_col)
        ws.cell(other_total, final_col).value = f"=SUM({col_letter}{other_start}:{col_letter}{other_end})"
        other_formula = f"{col_letter}{other_total}"

        if small:
            ws["D13"].value = f"=H{total_row}"
            ws["D14"].value = NR_PCT
            ws["D15"].value = "=ROUND(D13*D14/100,2)"
            ws["D16"].value = "=D13+D15"
            ws["D17"].value = MARGIN_PCT
            ws["D18"].value = "=ROUND(D16*D17/100,2)"
            ws["D19"].value = f"={sub_formula}"
            ws["D20"].value = f"={other_formula}"
            ws["D21"].value = "=D16+D18+D19+D20"
            ws["D22"].value = VAT_PCT
            ws["D23"].value = "=ROUND(D21*D22/100,2)"
            ws["D24"].value = "=D21+D23"
        else:
            ws["D13"].value = f"=H{total_row}"
            ws["D14"].value = NR_PCT
            ws["D15"].value = "=ROUND(D13*D14/100,2)"
            ws["D16"].value = f"={mat_formula}"
            ws["D17"].value = f"={eq_formula}"
            ws["D18"].value = "=D13+D15+D16+D17"
            ws["D19"].value = MARGIN_PCT
            ws["D20"].value = "=ROUND(D18*D19/100,2)"
            ws["D21"].value = f"={sub_formula}"
            ws["D22"].value = f"={other_formula}"
            ws["D23"].value = "=D18+D20+D21+D22"
            ws["D24"].value = VAT_PCT
            ws["D25"].value = "=ROUND(D23*D24/100,2)"
            ws["D26"].value = "=D23+D25"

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

    wsa = wb["Прил.А Расчет использ. обор."]
    for i, (name, unit, cost, life) in enumerate(EQUIP_A):
        r = 7 + i
        wsa.cell(r, 1).value = i + 1
        wsa.cell(r, 2).value = name
        wsa.cell(r, 3).value = unit
        wsa.cell(r, 4).value = cost
        wsa.cell(r, 5).value = life
        wsa.cell(r, 6).value = f"=IFERROR(D{r}/E{r}/21.54/8,0)"
    for c in range(1, 7):
        wsa.cell(14, c).value = None

    wb.save(OUT)
    print("saved", OUT)


if __name__ == "__main__":
    main()
