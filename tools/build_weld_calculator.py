# -*- coding: utf-8 -*-
"""Калькулятор сварки ООО «Асгард-Сервис» — генератор .xlsx."""
from __future__ import annotations

from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Protection, Side
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.drawing.image import Image as XLImage

OUT = Path(r"C:\Users\Nikita-ASGARD\Desktop\Калькулятор_сварки_ASGARD.xlsx")
LOGO = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\public\assets\img\logo-transparent.png")
PWD = "asgard"

# Цвета фирменные
NAVY = "1B3A5C"
GOLD = "C4A35A"
LIGHT = "F5F1E8"
YELLOW = "FFF2CC"
GREEN = "E2EFDA"
BLUE_IN = "0000FF"
GRAY = "D9D9D9"
WHITE = "FFFFFF"
RED_SOFT = "FCE4D6"

thin = Border(
    left=Side(style="thin", color="B0B0B0"),
    right=Side(style="thin", color="B0B0B0"),
    top=Side(style="thin", color="B0B0B0"),
    bottom=Side(style="thin", color="B0B0B0"),
)
thick_b = Border(bottom=Side(style="medium", color=NAVY))


def fill(hex_color: str) -> PatternFill:
    return PatternFill("solid", fgColor=hex_color)


def font(size=11, bold=False, color="000000", name="Calibri", italic=False):
    return Font(name=name, size=size, bold=bold, color=color, italic=italic)


def unlock(cell):
    cell.protection = Protection(locked=False)


def lock(cell, hide_formula=False):
    cell.protection = Protection(locked=True, hidden=hide_formula)


def style_label(cell, text, size=11, bold=False):
    cell.value = text
    cell.font = font(size=size, bold=bold, color=NAVY)
    cell.alignment = Alignment(vertical="center", wrap_text=True)


def style_input(cell, value=None):
    if value is not None:
        cell.value = value
    cell.fill = fill(YELLOW)
    cell.font = font(color=BLUE_IN, bold=True)
    cell.border = thin
    cell.alignment = Alignment(vertical="center", horizontal="left")
    unlock(cell)


def style_result(cell, formula=None, num_fmt=None):
    if formula is not None:
        cell.value = formula
    cell.fill = fill(GREEN)
    cell.font = font(bold=True, color="000000")
    cell.border = thin
    cell.alignment = Alignment(vertical="center")
    if num_fmt:
        cell.number_format = num_fmt
    lock(cell)


def style_header_row(ws, row, cols, text, fill_color=NAVY):
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=cols)
    c = ws.cell(row, 1, text)
    c.fill = fill(fill_color)
    c.font = font(size=13, bold=True, color=WHITE)
    c.alignment = Alignment(vertical="center", horizontal="left", indent=1)


def set_widths(ws, widths: dict):
    for col, w in widths.items():
        ws.column_dimensions[col].width = w


def add_logo(ws, anchor="A1", height=120):
    if not LOGO.exists():
        return
    img = XLImage(str(LOGO))
    ratio = img.width / max(img.height, 1)
    img.height = height
    img.width = int(height * ratio)
    img.anchor = anchor
    ws.add_image(img)


def build():
    wb = Workbook()

    # ─── Лист 3 сначала (нормы), чтобы на него ссылались ───
    ws_n = wb.active
    ws_n.title = "3. Нормы и ставки"
    build_norms(ws_n)

    ws_i = wb.create_sheet("1. Ввод", 0)
    build_input(ws_i)

    ws_r = wb.create_sheet("2. Отчёт", 1)
    build_report(ws_r)

    # Порядок вкладок
    wb._sheets = [ws_i, ws_r, ws_n]

    # Защита листов
    protect_input(ws_i)
    protect_report(ws_r)
    protect_norms(ws_n)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    wb.save(OUT)
    print(f"OK: {OUT}")


def build_norms(ws):
    add_logo(ws, "A1", 64)
    ws.row_dimensions[1].height = 28
    ws.row_dimensions[2].height = 28

    ws.merge_cells("C1:G1")
    ws["C1"] = "ООО «Асгард-Сервис» — базовые ставки и нормы выработки"
    ws["C1"].font = font(16, bold=True, color=NAVY)
    ws["C1"].alignment = Alignment(vertical="center")

    ws.merge_cells("C2:G2")
    ws["C2"] = "Жёлтые ячейки можно менять. Зелёные считаются сами. Защита листа без пароля (Рецензирование → Снять защиту)."
    ws["C2"].font = font(10, italic=True, color="666666")

    set_widths(ws, {
        "A": 28, "B": 16, "C": 16, "D": 16, "E": 16, "F": 16, "G": 16, "H": 42
    })

    # ── Ставки ──
    style_header_row(ws, 4, 5, "А. Ставки персонала (себестоимость без НДС)")
    ws.row_dimensions[4].height = 22

    headers = ["Показатель", "Значение", "Ед.", "Формула / смысл", ""]
    for i, h in enumerate(headers, 1):
        c = ws.cell(5, i, h)
        c.fill = fill(GOLD)
        c.font = font(10, bold=True, color=NAVY)
        c.border = thin

    rows_a = [
        (6, "Сварщик — ставка за смену", 12000, "₽/смена", "Ввод"),
        (7, "Монтажник — ставка за смену", 10000, "₽/смена", "Ввод"),
        (8, "Часов в смене", 11, "ч", "Ввод"),
        (9, "Коэффициент расходов", 2, "×", "×2 = налоги, накладные, простой"),
    ]
    for r, name, val, unit, note in rows_a:
        style_label(ws.cell(r, 1), name, bold=True)
        style_input(ws.cell(r, 2), val)
        ws.cell(r, 2).number_format = "#,##0.00" if r == 9 else "#,##0"
        ws.cell(r, 3, unit).font = font(10, color="666666")
        ws.cell(r, 4, note).font = font(9, color="666666")

    # Расчётные ставки часа
    calc_a = [
        (11, "Час сварщика с расходами", "=B6/B8*B9", "₽/чел·ч", "ставка / часы × коэфф."),
        (12, "Час монтажника с расходами", "=B7/B8*B9", "₽/чел·ч", "ставка / часы × коэфф."),
        (13, "Сварщиков в 1 посте (звене)", 1, "чел", "Ввод состава звена"),
        (14, "Монтажников в 1 посте", 2, "чел", "Ввод состава звена"),
        (15, "Стоимость 1 пост·часа", "=B11*B13+B12*B14", "₽/пост·ч", "сварщик + монтажники"),
        (16, "Стоимость 1 пост·смены", "=B15*B8", "₽/пост·смена", "пост·час × часы смены"),
    ]
    for r, name, val, unit, note in calc_a:
        style_label(ws.cell(r, 1), name, bold=True)
        if isinstance(val, str) and val.startswith("="):
            style_result(ws.cell(r, 2), val, '#,##0.00')
        else:
            style_input(ws.cell(r, 2), val)
            ws.cell(r, 2).number_format = "0"
        ws.cell(r, 3, unit).font = font(10, color="666666")
        ws.cell(r, 4, note).font = font(9, color="666666")

    # ── Состав / режим ──
    style_header_row(ws, 18, 5, "Б. Режим работы")
    style_label(ws.cell(19, 1), "Смен в сутки на 1 пост", bold=True)
    style_input(ws.cell(19, 2), 1)
    ws.cell(19, 3, "смена/сут").font = font(10, color="666666")
    ws.cell(19, 4, "Обычно 1; при 2-сменке поставьте 2").font = font(9, color="666666")

    style_label(ws.cell(20, 1), "Коэфф. использования РВ (k_irv)", bold=True)

    style_input(ws.cell(20, 2), 0.82)
    ws.cell(20, 2).number_format = "0.00"
    ws.cell(20, 3, "доля").font = font(10, color="666666")
    ws.cell(20, 4, "Потери на подготовку, допуск, перерывы").font = font(9, color="666666")

    # ── Демонтаж ──
    style_label(ws.cell(21, 1), "Демонтаж старых труб и доски", bold=True)
    style_input(ws.cell(21, 2), "Нет")
    ws.cell(21, 3, "Да / Нет").font = font(10, color="666666")
    ws.cell(21, 4, "Если «Да» — добавляем демонтаж к трудозатратам").font = font(9, color="666666")

    # ── Коэффициенты ──
    style_header_row(ws, 22, 5, "В. Коэффициенты условий (умножаются на трудоёмкость)")

    ws.cell(23, 1, "Материал").font = font(10, bold=True, color=NAVY)
    mats = [
        ("Углеродистая сталь", 1.00),
        ("Нержавейка", 1.25),
        ("Дуплекс", 1.40),
        ("Титан / цветной", 1.60),
    ]
    for i, (name, k) in enumerate(mats):
        ws.cell(24 + i, 1, name).border = thin
        style_input(ws.cell(24 + i, 2), k)
        ws.cell(24 + i, 2).number_format = "0.00"

    ws.cell(23, 3, "Положение шва").font = font(10, bold=True, color=NAVY)
    pos = [
        ("Нижнее", 1.00),
        ("Вертикальное", 1.20),
        ("Потолочное", 1.40),
        ("Смешанное", 1.25),
    ]
    for i, (name, k) in enumerate(pos):
        ws.cell(24 + i, 3, name).border = thin
        style_input(ws.cell(24 + i, 4), k)
        ws.cell(24 + i, 4).number_format = "0.00"

    ws.cell(29, 1, "Доступ / условия").font = font(10, bold=True, color=NAVY)
    acc = [
        ("Обычный", 1.00),
        ("Стеснённый / ОЗП", 1.30),
        ("Высота / леса", 1.15),
        ("ОЗП + высота", 1.45),
    ]
    for i, (name, k) in enumerate(acc):
        ws.cell(30 + i, 1, name).border = thin
        style_input(ws.cell(30 + i, 2), k)
        ws.cell(30 + i, 2).number_format = "0.00"

    ws.cell(29, 3, "Тип объекта (доп. к норме)").font = font(10, bold=True, color=NAVY)
    objs = [
        ("Труба", 1.00),
        ("Ёмкость", 1.15),
        ("Деталь", 1.10),
        ("Трубная доска", 1.35),
        ("Оборудование", 1.20),
    ]
    for i, (name, k) in enumerate(objs):
        ws.cell(30 + i, 3, name).border = thin
        style_input(ws.cell(30 + i, 4), k)
        ws.cell(30 + i, 4).number_format = "0.00"

    # ── Нормы выработки ──
    style_header_row(ws, 36, 8, "Г. Нормы выработки — на 1 сварщика за смену (без коэфф. условий)")
    ws.row_dimensions[36].height = 22

    # Таблица дюймов
    ws.cell(38, 1, "Г1. Дюймы шва / смену").font = font(11, bold=True, color=NAVY)
    ws.merge_cells("A38:F38")

    inch_headers = ["Метод сварки", "Труба", "Ёмкость", "Деталь", "Трубная доска", "Оборудование", "", "Примечание"]
    for i, h in enumerate(inch_headers, 1):
        c = ws.cell(39, i, h)
        c.fill = fill(GOLD)
        c.font = font(9, bold=True, color=NAVY)
        c.border = thin
        c.alignment = Alignment(wrap_text=True, horizontal="center", vertical="center")
    ws.row_dimensions[39].height = 30

    # expert norms: inches per welder-shift
    inch_norms = [
        ("Ручная (РД / MMA)", 20, 16, 18, 10, 14, "Электрод, ручной режим"),
        ("Полуавтомат (MIG/MAG)", 35, 28, 30, 16, 24, "Ориентир CRM ~4 стыка Ду50 ≈ 8″; здесь дюймы"),
        ("Автомат (орбитальная)", 55, 45, 48, 26, 40, "Орбитальный автомат на трубе"),
        ("Лазер", 70, 58, 62, 32, 50, "Высокая скорость, нужен доступ"),
        ("Аргон TIG", 18, 14, 16, 9, 12, "Нержавейка, тонкая стенка, корень"),
    ]
    for i, row in enumerate(inch_norms):
        r = 40 + i
        ws.cell(r, 1, row[0]).border = thin
        ws.cell(r, 1).font = font(10, bold=True)
        for c in range(2, 7):
            style_input(ws.cell(r, c), row[c - 1])
            ws.cell(r, c).number_format = "0"
            ws.cell(r, c).alignment = Alignment(horizontal="center")
        ws.cell(r, 8, row[6]).font = font(8, color="666666")

    # Таблица стыков
    ws.cell(46, 1, "Г2. Стыки / смену (ориентир при типовом Ду; иначе лучше считать дюймами)").font = font(11, bold=True, color=NAVY)
    ws.merge_cells("A46:F46")

    for i, h in enumerate(inch_headers, 1):
        c = ws.cell(47, i, h)
        c.fill = fill(GOLD)
        c.font = font(9, bold=True, color=NAVY)
        c.border = thin
        c.alignment = Alignment(wrap_text=True, horizontal="center", vertical="center")

    joint_norms = [
        ("Ручная (РД / MMA)", 5, 4, 5, 2, 3, "Стык среднего Ду (~50–80)"),
        ("Полуавтомат (MIG/MAG)", 8, 6, 7, 3, 5, "Согласовано с weld_joint_shift CRM ≈4–6"),
        ("Автомат (орбитальная)", 12, 9, 10, 5, 8, ""),
        ("Лазер", 15, 12, 13, 6, 10, ""),
        ("Аргон TIG", 4, 3, 4, 2, 3, "Корень + облицовка"),
    ]
    for i, row in enumerate(joint_norms):
        r = 48 + i
        ws.cell(r, 1, row[0]).border = thin
        ws.cell(r, 1).font = font(10, bold=True)
        for c in range(2, 7):
            style_input(ws.cell(r, c), row[c - 1])
            ws.cell(r, c).number_format = "0"
            ws.cell(r, c).alignment = Alignment(horizontal="center")
        ws.cell(r, 8, row[6]).font = font(8, color="666666")

    # Таблица см шва
    ws.cell(54, 1, "Г3. см шва / смену (прямолинейный / кольцевой шов без пересчёта в стыки)").font = font(11, bold=True, color=NAVY)
    ws.merge_cells("A54:F54")

    for i, h in enumerate(inch_headers, 1):
        c = ws.cell(55, i, h)
        c.fill = fill(GOLD)
        c.font = font(9, bold=True, color=NAVY)
        c.border = thin
        c.alignment = Alignment(wrap_text=True, horizontal="center", vertical="center")

    cm_norms = [
        ("Ручная (РД / MMA)", 90, 70, 80, 45, 60, ""),
        ("Полуавтомат (MIG/MAG)", 150, 120, 130, 70, 100, ""),
        ("Автомат (орбитальная)", 240, 190, 210, 110, 160, ""),
        ("Лазер", 320, 260, 280, 150, 220, ""),
        ("Аргон TIG", 70, 55, 60, 35, 50, ""),
    ]
    for i, row in enumerate(cm_norms):
        r = 56 + i
        ws.cell(r, 1, row[0]).border = thin
        ws.cell(r, 1).font = font(10, bold=True)
        for c in range(2, 7):
            style_input(ws.cell(r, c), row[c - 1])
            ws.cell(r, c).number_format = "0"
            ws.cell(r, c).alignment = Alignment(horizontal="center")
        ws.cell(r, 8, row[6]).font = font(8, color="666666")

    # ── Приварка труб к трубной доске — отдельная норма ──
    ws.cell(62, 1, "Г4. Приварка труб к трубной доске — обварок за смену (1 сварщик)").font = font(11, bold=True, color="B00000")
    ws.merge_cells("A62:F62")
    ws.cell(62, 1).value = (
        "Г4. Приварка труб к трубной доске — обварок за смену (1 сварщик). "
        "Считать СТЫКАМИ, не дюймами: один стык Ду51 ≈ 2″, дюймовая норма занижает в разы."
    )

    ws.cell(63, 1, "Метод сварки").fill = fill(GOLD)
    ws.cell(63, 1).font = font(9, bold=True, color=NAVY)
    ws.cell(63, 1).border = thin
    ws.cell(63, 2, "Обварок / смену").fill = fill(GOLD)
    ws.cell(63, 2).font = font(9, bold=True, color=NAVY)
    ws.cell(63, 2).border = thin
    ws.cell(63, 8, "Комментарий").font = font(9, bold=True, color=NAVY)

    weld_norms = [
        ("Ручная (РД / MMA)", 50, "Факт #354: 31,2 грязных обварок/смену ÷0,82 ×1,30 = 50 чистая"),
        ("Полуавтомат (MIG/MAG)", 70, "Ориентир: ×1,4 к ручной"),
        ("Автомат (орбитальная)", 110, "Орбитальная головка"),
        ("Лазер", 130, "При наличии оснастки"),
        ("Аргон TIG", 35, "Нержавейка, тонкая стенка, корень"),
    ]
    for i, (name, norm, note) in enumerate(weld_norms):
        r = 64 + i
        ws.cell(r, 1, name).border = thin
        ws.cell(r, 1).font = font(10, bold=True)
        style_input(ws.cell(r, 2), norm)
        ws.cell(r, 2).number_format = "0"
        ws.cell(r, 2).alignment = Alignment(horizontal="center")
        ws.cell(r, 8, note).font = font(8, color="666666")

    # ── Демонтаж + ИТР ──
    ws.cell(74, 1, "Г5. Демонтаж старых труб из трубной доски (1 слесарь-монтажник)").font = font(11, bold=True, color="B00000")
    ws.merge_cells("A74:F74")

    ws.cell(75, 1, "Операция").fill = fill(GOLD)
    ws.cell(75, 1).font = font(9, bold=True, color=NAVY)
    ws.cell(75, 1).border = thin
    ws.cell(75, 2, "Обварок / смену").fill = fill(GOLD)
    ws.cell(75, 2).font = font(9, bold=True, color=NAVY)
    ws.cell(75, 2).border = thin
    ws.cell(75, 8, "Комментарий").font = font(9, bold=True, color=NAVY)

    demount_norms = [
        ("Вырезка старых труб", 70, "Калибровка по факту #354: 1700 труб ≈ 38 смен звена"),
        ("Установка новых труб (развальцовка/подгонка)", 35, "Калибровка: 1700 труб ≈ 77 смен звена"),
    ]
    for i, (name, norm, note) in enumerate(demount_norms):
        r = 76 + i
        ws.cell(r, 1, name).border = thin
        ws.cell(r, 1).font = font(10, bold=True)
        style_input(ws.cell(r, 2), norm)
        ws.cell(r, 2).number_format = "0"
        ws.cell(r, 2).alignment = Alignment(horizontal="center")
        ws.cell(r, 8, note).font = font(8, color="666666")

    ws.cell(79, 1, "Г6. ИТР и мастера (на 1 звено, чел/смена)").font = font(11, bold=True, color="B00000")
    ws.merge_cells("A79:F79")
    for col, h in [(1, "Роль"), (2, "Чел на звено"), (3, "Ставка, ₽/смена")]:
        c = ws.cell(80, col, h)
        c.fill = fill(GOLD)
        c.font = font(9, bold=True, color=NAVY)
        c.border = thin

    itr_rows = [
        ("Мастер / прораб", 1.0, 13000),
        ("ИТР / ПТО", 0.25, 13000),
    ]
    for i, (role, per_crew, rate) in enumerate(itr_rows):
        r = 81 + i
        ws.cell(r, 1, role).border = thin
        ws.cell(r, 1).font = font(10, bold=True)
        style_input(ws.cell(r, 2), per_crew)
        ws.cell(r, 2).number_format = "0.00"
        style_input(ws.cell(r, 3), rate)
        ws.cell(r, 3).number_format = "#,##0"

    # Справочник методов / объектов для INDEX-MATCH
    ws.cell(90, 1, "Д. Справочники для формул (не трогать порядок строк)").font = font(11, bold=True, color=NAVY)
    ws.merge_cells("A90:D90")

    methods = ["Ручная (РД / MMA)", "Полуавтомат (MIG/MAG)", "Автомат (орбитальная)", "Лазер", "Аргон TIG"]
    objects = ["Труба", "Ёмкость", "Деталь", "Трубная доска", "Оборудование"]
    units = ["Дюймы", "Стыки", "см шва", "м шва", "Трубный пучок"]
    modes = ["В чел/часах", "В деньгах", "Бригада под срок"]

    ws.cell(91, 1, "Методы").font = font(9, bold=True)
    for i, m in enumerate(methods):
        ws.cell(92 + i, 1, m)
        lock(ws.cell(92 + i, 1))

    ws.cell(91, 2, "Объекты").font = font(9, bold=True)
    for i, o in enumerate(objects):
        ws.cell(92 + i, 2, o)
        lock(ws.cell(92 + i, 2))

    ws.cell(91, 3, "Единицы").font = font(9, bold=True)
    for i, u in enumerate(units):
        ws.cell(92 + i, 3, u)
        lock(ws.cell(92 + i, 3))

    ws.cell(91, 4, "Режимы отчёта").font = font(9, bold=True)
    for i, m in enumerate(modes):
        ws.cell(92 + i, 4, m)
        lock(ws.cell(92 + i, 4))

    # Колонка объекта → индекс столбца нормы (2..6)
    ws.cell(91, 6, "Кол. нормы").font = font(9, bold=True)
    for i in range(5):
        ws.cell(92 + i, 6, i + 2)  # column index in inch table
        lock(ws.cell(92 + i, 6))

    ws.cell(100, 1, "Примечание").font = font(10, bold=True, color=NAVY)
    ws.merge_cells("A101:H106")
    ws["A101"] = (
        "1) Нормы — ориентир Асгард. Сварка трубной доски РД — по факту ГНШ #354 "
        "(3400 обварок / 36 смен ≈ 94 в смену). Остальные калибровать по факту бригад.\n"
        "2) Деньги: (ставка смены / часы смены) × коэфф. расходов. НДС не включён.\n"
        "3) 1 звено = 1 сварщик + 2 монтажника. Мастера и ИТР — отдельно, таблица Г6.\n"
        "4) Трубный пучок считается по Г4 — в ОБВАРКАХ, не в дюймах. "
        "Обварки = трубки × стороны. Пример: 1700 труб Ду51 × 2 = 3400 обварок.\n"
        "5) Дюймы — для кольцевых швов трубопроводов. Для приварки труб к доске — только обварки.\n"
        "6) Галочка «Демонтаж = Да» добавляет вырезку старых труб (Г5) к трудозатратам.\n"
        "7) Защита листа без пароля: Рецензирование → Снять защиту листа."
    )
    ws["A101"].alignment = Alignment(wrap_text=True, vertical="top")
    ws["A101"].font = font(9, color="444444")

    # Named-ish cells via fixed addresses used in formulas on other sheets
    # Freeze
    ws.freeze_panes = "A4"
    ws.sheet_view.showGridLines = False
    ws.sheet_properties.tabColor = GOLD


def build_input(ws):
    add_logo(ws, "A1", 118)
    ws.row_dimensions[1].height = 36
    ws.row_dimensions[2].height = 22
    ws.row_dimensions[3].height = 10

    ws.merge_cells("C1:G1")
    ws["C1"] = "Калькулятор сварки — ООО «Асгард-Сервис»"
    ws["C1"].font = font(18, bold=True, color=NAVY)
    ws["C1"].alignment = Alignment(vertical="center")

    ws.merge_cells("C2:G2")
    ws["C2"] = "Шаг за шагом: объект → объём → метод → что считать. Жёлтое — ввод. Зелёное — результат."
    ws["C2"].font = font(10, italic=True, color="666666")

    set_widths(ws, {
        "A": 3, "B": 34, "C": 28, "D": 14, "E": 3, "F": 28, "G": 18, "H": 22, "I": 3
    })

    # ── Шаг 1 ──
    ws.merge_cells("B4:D4")
    ws["B4"] = "1. Что варим?"
    ws["B4"].fill = fill(NAVY)
    ws["B4"].font = font(12, bold=True, color=WHITE)
    ws["B4"].alignment = Alignment(vertical="center", indent=1)
    ws.row_dimensions[4].height = 22

    style_label(ws["B5"], "Тип объекта")
    style_input(ws["C5"], "Труба")
    ws["D5"] = "труба / ёмкость / деталь / трубная доска / оборудование"
    ws["D5"].font = font(8, color="888888")

    style_label(ws["B6"], "Материал")
    style_input(ws["C6"], "Углеродистая сталь")

    style_label(ws["B7"], "Положение шва")
    style_input(ws["C7"], "Нижнее")

    style_label(ws["B8"], "Условия доступа")
    style_input(ws["C8"], "Обычный")

    # ── Шаг 2 ──
    ws.merge_cells("B10:D10")
    ws["B10"] = "2. Объём работ"
    ws["B10"].fill = fill(NAVY)
    ws["B10"].font = font(12, bold=True, color=WHITE)
    ws["B10"].alignment = Alignment(vertical="center", indent=1)

    style_label(ws["B11"], "Единица измерения объёма")
    style_input(ws["C11"], "Дюймы")
    ws["D11"] = "для пучка — «Трубный пучок»"
    ws["D11"].font = font(8, color="888888")

    style_label(ws["B12"], "Количество / число трубок")
    style_input(ws["C12"], 120)
    ws["C12"].number_format = "#,##0.00"
    ws["D12"] = "дюймы/стыки/см/м — или число трубок в пучке"
    ws["D12"].font = font(8, color="888888")

    style_label(ws["B13"], "Диаметр трубы Ду, мм")
    style_input(ws["C13"], 108)
    ws["C13"].number_format = "0"
    ws["D13"] = "обязателен для пучка и стыков→дюймы"
    ws["D13"].font = font(8, color="888888")

    style_label(ws["B14"], "Толщина стенки, мм")
    style_input(ws["C14"], 4)
    ws["C14"].number_format = "0.0"
    ws["D14"] = "справочно"
    ws["D14"].font = font(8, color="888888")

    style_label(ws["B15"], "Сторон обварки (пучок)")
    style_input(ws["C15"], 2)
    ws["C15"].number_format = "0"
    ws["D15"] = "1 = одна доска/сторона; 2 = обварка с двух сторон"
    ws["D15"].font = font(8, color="888888")

    # Авто: обварки = трубки × стороны (только для пучка; иначе = кол-во если стыки)
    style_label(ws["B16"], "Обварок / стыков (авто)")
    style_result(
        ws["C16"],
        '=IF(C11="Трубный пучок",C12*C15,IF(C11="Стыки",C12,""))',
        "#,##0",
    )
    ws["D16"] = "пучок: трубки × стороны  →  1000×2 = 2000 обварок"
    ws["D16"].font = font(8, color="888888")

    style_label(ws["B17"], "Условные дюймы (справочно)")
    style_result(
        ws["C17"],
        '=IF(C11="Дюймы",C12,'
        'IF(C11="Стыки",C12*C13/25.4,'
        'IF(C11="Трубный пучок",C12*C15*C13/25.4,'
        'IF(C11="см шва",C12/2.54,'
        'IF(C11="м шва",C12*100/2.54,0)))))',
        "#,##0.00",
    )
    ws["D17"] = "только для справки; пучок считается в обварках"
    ws["D17"].font = font(8, color="888888")

    style_label(ws["B18"], "Рабочий объём → в расчёт")
    style_result(
        ws["C18"],
        '=IF(C11="Трубный пучок",C16,C12)',
        "#,##0.00",
    )
    ws["D18"] = "пучок → обварки (стыки); иначе — как в «Количество»"
    ws["D18"].font = font(8, color="888888")

    # ── Шаг 3 ──
    ws.merge_cells("B20:D20")
    ws["B20"] = "3. Тип сварки"
    ws["B20"].fill = fill(NAVY)
    ws["B20"].font = font(12, bold=True, color=WHITE)
    ws["B20"].alignment = Alignment(vertical="center", indent=1)

    style_label(ws["B21"], "Метод")
    style_input(ws["C21"], "Полуавтомат (MIG/MAG)")

    # ── Шаг 4 ──
    ws.merge_cells("B23:D23")
    ws["B23"] = "4. В чём нужен расчёт?"
    ws["B23"].fill = fill(NAVY)
    ws["B23"].font = font(12, bold=True, color=WHITE)
    ws["B23"].alignment = Alignment(vertical="center", indent=1)

    style_label(ws["B24"], "Режим")
    style_input(ws["C24"], "В деньгах")

    style_label(ws["B25"], "Срок, календарных дней")
    style_input(ws["C25"], "")
    ws["C25"].number_format = "0"
    ws["D25"] = "пусто = 1 пост; число = подберём посты"
    ws["D25"].font = font(8, color="888888")

    style_label(ws["B26"], "Название объекта / заказ")
    style_input(ws["C26"], "Пример: обвязка насосной")
    ws.merge_cells("C26:D26")
    unlock(ws["C26"])
    unlock(ws["D26"])

    # ── Шаг 5: демонтаж и персонал ──
    ws.merge_cells("B28:D28")
    ws["B28"] = "5. Демонтаж и персонал"
    ws["B28"].fill = fill(NAVY)
    ws["B28"].font = font(12, bold=True, color=WHITE)
    ws["B28"].alignment = Alignment(vertical="center", indent=1)

    style_label(ws["B29"], "Демонтаж старых труб / доски")
    style_input(ws["C29"], "Нет")
    ws["C29"].number_format = "@"
    ws["D29"] = "Да — добавить вырезку старых труб (Г5)"
    ws["D29"].font = font(8, color="888888")

    style_label(ws["B30"], "Мастеров на звено")
    style_input(ws["C30"], 1.0)
    ws["C30"].number_format = "0.00"
    ws["D30"] = "1 = свой мастер на каждое звено"
    ws["D30"].font = font(8, color="888888")

    style_label(ws["B31"], "ИТР / ПТО на звено")
    style_input(ws["C31"], 0.25)
    ws["C31"].number_format = "0.00"
    ws["D31"] = "доля ставки ИТР на звено"
    ws["D31"].font = font(8, color="888888")

    style_label(ws["B32"], "Резерв / прочие работы, %")
    style_input(ws["C32"], 0)
    ws["C32"].number_format = "0"
    ws["D32"] = "% на корпус, РНИ, механизмы вне сварки"
    ws["D32"].font = font(8, color="888888")

    # Validations
    dv_obj = DataValidation(type="list", formula1='"Труба,Ёмкость,Деталь,Трубная доска,Оборудование"', allow_blank=False)
    dv_mat = DataValidation(type="list", formula1='"Углеродистая сталь,Нержавейка,Дуплекс,Титан / цветной"', allow_blank=False)
    dv_pos = DataValidation(type="list", formula1='"Нижнее,Вертикальное,Потолочное,Смешанное"', allow_blank=False)
    dv_acc = DataValidation(type="list", formula1='"Обычный,Стеснённый / ОЗП,Высота / леса,ОЗП + высота"', allow_blank=False)
    dv_unit = DataValidation(
        type="list",
        formula1='"Дюймы,Стыки,см шва,м шва,Трубный пучок"',
        allow_blank=False,
    )
    dv_sides = DataValidation(type="list", formula1='"1,2"', allow_blank=False)
    dv_method = DataValidation(
        type="list",
        formula1='"Ручная (РД / MMA),Полуавтомат (MIG/MAG),Автомат (орбитальная),Лазер,Аргон TIG"',
        allow_blank=False,
    )
    dv_mode = DataValidation(type="list", formula1='"В чел/часах,В деньгах,Бригада под срок"', allow_blank=False)
    dv_yes = DataValidation(type="list", formula1='"Да,Нет"', allow_blank=False)
    for dv, cell in [
        (dv_obj, "C5"), (dv_mat, "C6"), (dv_pos, "C7"), (dv_acc, "C8"),
        (dv_unit, "C11"), (dv_sides, "C15"), (dv_method, "C21"), (dv_mode, "C24"),
        (dv_yes, "C29"),
    ]:
        dv.add(cell)
        ws.add_data_validation(dv)

    # ── Правая панель: быстрый итог ──
    ws.merge_cells("F4:H4")
    ws["F4"] = "Итог (считается автоматически)"
    ws["F4"].fill = fill(GOLD)
    ws["F4"].font = font(12, bold=True, color=NAVY)
    ws["F4"].alignment = Alignment(vertical="center", indent=1)

    quick = [
        (5, "Норма выработки (ед/смену)", "='2. Отчёт'!C12", "#,##0.00"),
        (6, "Трудоёмкость сварщика, чел·ч", "='2. Отчёт'!C18", "#,##0.00"),
        (7, "Трудоёмкость монтажников, чел·ч", "='2. Отчёт'!C19", "#,##0.00"),
        (8, "Всего чел·ч звена", "='2. Отчёт'!C20", "#,##0.00"),
        (9, "Смен на 1 пост", "='2. Отчёт'!C22", "#,##0.00"),
        (10, "Календарных дней (1 пост)", "='2. Отчёт'!C23", "#,##0.00"),
        (11, "Постов (звеньев) нужно", "='2. Отчёт'!C25", "0"),
        (12, "Людей всего", "='2. Отчёт'!C27", "0"),
        (13, "Себестоимость, ₽ без НДС", "='2. Отчёт'!C30", '#,##0 ₽'),
    ]
    for r, label, formula, fmt in quick:
        style_label(ws.cell(r, 6), label)
        style_result(ws.cell(r, 7), formula, fmt)
        ws.merge_cells(start_row=r, start_column=7, end_row=r, end_column=8)

    ws.merge_cells("F15:H18")
    ws["F15"] = (
        "Трубный пучок (важно):\n"
        "• Тип объекта = «Трубная доска»\n"
        "• Единица = «Трубный пучок»\n"
        "• Трубки × сторон обварки = число обварок\n"
        "  Пример: 1000 трубок Ду51 с 2 сторон → 2000 обварок\n"
        "• Считаем в дюймах: обварки × (Ду/25.4)"
    )
    ws["F15"].alignment = Alignment(wrap_text=True, vertical="top")
    ws["F15"].font = font(9, color="444444")
    ws["F15"].fill = fill(LIGHT)
    ws["F15"].border = thin

    ws.merge_cells("F20:H23")
    ws["F20"] = (
        "Как читать:\n"
        "• Без срока → 1 пост (1 сварщик + 2 монтажника).\n"
        "• Со сроком → растёт число постов.\n"
        "• Полный разбор — лист «2. Отчёт».\n"
        "• Нормы — лист «3. Нормы и ставки»."
    )
    ws["F20"].alignment = Alignment(wrap_text=True, vertical="top")
    ws["F20"].font = font(9, color="444444")
    ws["F20"].fill = fill(LIGHT)
    ws["F20"].border = thin

    # Условное форматирование через openpyxl FormulaRule ломало книгу в Excel
    # («ошибка в части содержимого»). Подсветку делаем подсказкой, не CF.

    ws.freeze_panes = "B4"
    ws.sheet_view.showGridLines = False
    ws.sheet_properties.tabColor = NAVY
    ws["C5"].fill = fill(YELLOW)  # focus


def build_report(ws):
    """Отчёт. Фиксированные ячейки результата (на них ссылается «1. Ввод»):
    C12 норма, C18 сварщик чел·ч, C19 монтажники, C20 всего,
    C22 смен/пост, C23 дней, C25 постов, C27 людей, C30 стоимость.
    """
    add_logo(ws, "A1", 64)
    ws.row_dimensions[1].height = 28

    ws.merge_cells("C1:F1")
    ws["C1"] = "Отчёт по расчёту сварки"
    ws["C1"].font = font(16, bold=True, color=NAVY)

    ws.merge_cells("C2:F2")
    ws["C2"] = "Все цифры — формулы. Меняйте только жёлтые поля на «1. Ввод» или «3. Нормы и ставки»."
    ws["C2"].font = font(9, italic=True, color="666666")

    set_widths(ws, {"A": 3, "B": 44, "C": 18, "D": 58, "E": 12, "F": 12})

    def row(r, lab, formula, note, fmt="#,##0.00", result=True):
        style_label(ws.cell(r, 2), lab)
        if result:
            style_result(ws.cell(r, 3), formula, fmt)
        else:
            style_result(ws.cell(r, 3), formula, fmt)
            ws.cell(r, 3).fill = fill(LIGHT)
            ws.cell(r, 3).font = font(color="006600")
        ws.cell(r, 4, note).font = font(8, color="888888")
        ws.cell(r, 4).alignment = Alignment(wrap_text=True, vertical="center")

    # А. Ввод
    ws.merge_cells("B4:D4")
    ws["B4"] = "А. Что считаем"
    ws["B4"].fill = fill(NAVY)
    ws["B4"].font = font(11, bold=True, color=WHITE)

    row(5, "Объект / заказ", "='1. Ввод'!C26", "из ввода", "@", False)
    row(6, "Тип объекта", "='1. Ввод'!C5", "", "@", False)
    row(7, "Метод сварки", "='1. Ввод'!C21", "", "@", False)
    row(8, "Рабочий объём", "='1. Ввод'!C18", "пучок — в обварках", "#,##0.00", False)
    row(9, "Единица в расчёте",
        '=IF(\'1. Ввод\'!C11="Трубный пучок","Стыки",\'1. Ввод\'!C11)',
        "пучок → стыки", "@", False)
    row(10, "Режим расчёта", "='1. Ввод'!C24", "", "@", False)
    row(11, "Срок, дней (если задан)", "='1. Ввод'!C25", "пусто = без срока", "0", False)

    # Служебные: обварки и исходная единица
    style_label(ws["B36"], "Обварок (если пучок/стыки)")
    style_result(ws["C36"], "='1. Ввод'!C16", "#,##0")
    ws["D36"] = "трубки × стороны"
    ws["D36"].font = font(8, color="888888")

    style_label(ws["B12"], "Базовая норма выработки")
    style_result(
        ws["C12"],
        '='
        # пучок и стыки → таблица Г4 (обварок/смену)
        'IF(OR(\'1. Ввод\'!C11="Трубный пучок",\'1. Ввод\'!C11="Стыки"),'
        'IF(\'1. Ввод\'!C5="Трубная доска",'
        'INDEX(\'3. Нормы и ставки\'!B64:B68,'
        'MATCH(\'1. Ввод\'!C21,\'3. Нормы и ставки\'!A64:A68,0)),'
        'INDEX(\'3. Нормы и ставки\'!B48:F52,'
        'MATCH(\'1. Ввод\'!C21,\'3. Нормы и ставки\'!A48:A52,0),'
        'MATCH(\'1. Ввод\'!C5,\'3. Нормы и ставки\'!B47:F47,0))),'
        'IF(\'1. Ввод\'!C11="Дюймы",'
        'INDEX(\'3. Нормы и ставки\'!B40:F44,'
        'MATCH(\'1. Ввод\'!C21,\'3. Нормы и ставки\'!A40:A44,0),'
        'MATCH(\'1. Ввод\'!C5,\'3. Нормы и ставки\'!B39:F39,0)),'
        'IF(\'1. Ввод\'!C11="см шва",'
        'INDEX(\'3. Нормы и ставки\'!B56:F60,'
        'MATCH(\'1. Ввод\'!C21,\'3. Нормы и ставки\'!A56:A60,0),'
        'MATCH(\'1. Ввод\'!C5,\'3. Нормы и ставки\'!B55:F55,0)),'
        'IF(\'1. Ввод\'!C11="м шва",'
        'INDEX(\'3. Нормы и ставки\'!B56:F60,'
        'MATCH(\'1. Ввод\'!C21,\'3. Нормы и ставки\'!A56:A60,0),'
        'MATCH(\'1. Ввод\'!C5,\'3. Нормы и ставки\'!B55:F55,0))/100,'
        '0))))',
        "#,##0.00",
    )
    ws["D12"] = "пучок/стыки на доске → Г4 (обварок/смену); иначе — таблицы Г1–Г3"
    ws["D12"].font = font(8, color="888888")

    ws.merge_cells("B14:D14")
    ws["B14"] = "Б. Коэффициенты условий"
    ws["B14"].fill = fill(NAVY)
    ws["B14"].font = font(11, bold=True, color=WHITE)

    row(15, "k материал",
        "=INDEX('3. Нормы и ставки'!B24:B27,MATCH('1. Ввод'!C6,'3. Нормы и ставки'!A24:A27,0))",
        "лист 3 / блок В", "0.00")
    row(16, "k положение",
        "=INDEX('3. Нормы и ставки'!D24:D27,MATCH('1. Ввод'!C7,'3. Нормы и ставки'!C24:C27,0))",
        "", "0.00")
    row(17, "k доступ × k объект",
        "=INDEX('3. Нормы и ставки'!B30:B33,MATCH('1. Ввод'!C8,'3. Нормы и ставки'!A30:A33,0))"
        "*IF(AND('1. Ввод'!C5=\"Трубная доска\","
        "OR('1. Ввод'!C11=\"Трубный пучок\",'1. Ввод'!C11=\"Стыки\")),"
        "1,"
        "INDEX('3. Нормы и ставки'!D30:D34,MATCH('1. Ввод'!C5,'3. Нормы и ставки'!C30:C34,0)))",
        "доступ × тип объекта; для доски k_объект=1 (норма Г4 уже досковая)", "0.00")

    # Effective norm after coeffs (вспомогательные C31/C32)
    style_label(ws["B31"], "Норма с учётом коэффициентов")
    style_result(ws["C31"], "=IF(C12=0,0,C12/(C15*C16*C17))", "#,##0.00")
    ws["D31"] = "норма_база / (kмат×kпол×kдост×kобъект) — меньше норма → больше часов"
    ws["D31"].font = font(8, color="888888")

    # Welder shifts raw
    style_label(ws["B32"], "Смен сварщика (чистых)")
    style_result(
        ws["C32"],
        "=IF(C31<=0,0,'1. Ввод'!C18/C31/'3. Нормы и ставки'!B20)",
        "#,##0.00",
    )
    ws["D32"] = "рабочий объём / норма_эфф / k_irv  → смены сварщика"
    ws["D32"].font = font(8, color="888888")

    # Hours outputs at fixed cells
    style_label(ws["B18"], "Чел·часы сварщиков")
    style_result(
        ws["C18"],
        "=C32*'3. Нормы и ставки'!B8",
        "#,##0.00",
    )
    ws["D18"] = "смен-сварщиков × часов смены (норма снята на 1 сварщика)"
    ws["D18"].font = font(8, color="888888")

    style_label(ws["B19"], "Чел·часы монтажников")
    style_result(
        ws["C19"],
        "=C22*'3. Нормы и ставки'!B14*'3. Нормы и ставки'!B8",
        "#,##0.00",
    )
    ws["D19"] = "смены календарные × монтажников в посте × часов смены"
    ws["D19"].font = font(8, color="888888")

    style_label(ws["B20"], "Всего чел·часов звена")
    style_result(ws["C20"], "=C18+C19", "#,##0.00")
    ws["D20"] = "сварщики + монтажники"
    ws["D20"].font = font(8, color="888888")

    # Visual section banner for hours — put above 18
    # Row 17 is k — insert banner by using fill on B18 area only via note.

    ws.merge_cells("B21:D21")
    ws["B21"] = "В. Срок и посты (звенья)"
    ws["B21"].fill = fill(NAVY)
    ws["B21"].font = font(11, bold=True, color=WHITE)

    style_label(ws["B22"], "Смен работы на 1 пост")
    style_result(
        ws["C22"],
        "=IF('3. Нормы и ставки'!B13<=0,C32,C32/'3. Нормы и ставки'!B13)",
        "#,##0.00",
    )
    ws["D22"] = "смен-сварщиков / сварщиков в звене (параллельная работа)"
    ws["D22"].font = font(8, color="888888")

    style_label(ws["B23"], "Календарных дней при 1 посте")
    style_result(
        ws["C23"],
        "=IF('3. Нормы и ставки'!B19<=0,0,ROUNDUP(C22/'3. Нормы и ставки'!B19,0))",
        "#,##0.00",
    )
    ws["D23"] = "CEIL(смены / смен_в_сутки)"
    ws["D23"].font = font(8, color="888888")

    style_label(ws["B24"], "Срок задан?")
    style_result(
        ws["C24"],
        '=IF(OR(\'1. Ввод\'!C25="",\'1. Ввод\'!C25=0),"нет","да")',
        "@",
    )
    ws["D24"] = "если нет — всегда 1 пост"
    ws["D24"].font = font(8, color="888888")

    style_label(ws["B25"], "Постов (звеньев) нужно")
    style_result(
        ws["C25"],
        '=IF(C24="нет",1,'
        'MAX(1,ROUNDUP(C23/MAX(\'1. Ввод\'!C25,0.001),0)))',
        "0",
    )
    ws["D25"] = "CEIL(дней_при_1_посте / срок); минимум 1"
    ws["D25"].font = font(8, color="888888")

    style_label(ws["B26"], "Сварщиков")
    style_result(ws["C26"], "=C25*'3. Нормы и ставки'!B13", "0")
    ws["D26"] = "постов × сварщиков в посте"
    ws["D26"].font = font(8, color="888888")

    style_label(ws["B27"], "Людей всего в бригаде")
    style_result(
        ws["C27"],
        "=C25*('3. Нормы и ставки'!B13+'3. Нормы и ставки'!B14)",
        "0",
    )
    ws["D27"] = "пост × (1 сварщик + 2 монтажника)"
    ws["D27"].font = font(8, color="888888")

    style_label(ws["B28"], "Дней фактом при N постах")
    style_result(
        ws["C28"],
        "=IF(C25<=0,0,ROUNDUP(C23/C25,0))",
        "0",
    )
    ws["D28"] = "параллельные посты сокращают календарь"
    ws["D28"].font = font(8, color="888888")

    # ── Демонтаж ──
    ws.merge_cells("B43:D43")
    ws["B43"] = "Д. Демонтаж (если включён на «1. Ввод»)"
    ws["B43"].fill = fill("B00000")
    ws["B43"].font = font(11, bold=True, color=WHITE)

    style_label(ws["B44"], "Демонтаж включён?")
    style_result(ws["C44"], "='1. Ввод'!C29", "@")
    ws["D44"] = "Да/Нет"
    ws["D44"].font = font(8, color="888888")

    style_label(ws["B45"], "Труб демонтировать (шт)")
    style_result(
        ws["C45"],
        '=IF(C44<>"Да",0,\'1. Ввод\'!C12)',
        "#,##0",
    )
    ws["D45"] = "число трубок из ввода"
    ws["D45"].font = font(8, color="888888")

    style_label(ws["B46"], "Смен на вырезку старых труб")
    style_result(
        ws["C46"],
        "=IF(C44<>\"Да\",0,IF('3. Нормы и ставки'!B76<=0,0,"
        "C45/'3. Нормы и ставки'!B76/'3. Нормы и ставки'!B20))",
        "#,##0.00",
    )
    ws["D46"] = "трубки / норма Г5 / k_irv"
    ws["D46"].font = font(8, color="888888")

    style_label(ws["B47"], "Смен на установку новых труб")
    style_result(
        ws["C47"],
        "=IF(C44<>\"Да\",0,IF('3. Нормы и ставки'!B77<=0,0,"
        "C45/'3. Нормы и ставки'!B77/'3. Нормы и ставки'!B20))",
        "#,##0.00",
    )
    ws["D47"] = "трубки / норма Г5 (установка) / k_irv"
    ws["D47"].font = font(8, color="888888")

    style_label(ws["B48"], "Чел-часов на монтаж/демонтаж труб")
    style_result(
        ws["C48"],
        "=(C46+C47)*'3. Нормы и ставки'!B14*'3. Нормы и ставки'!B8",
        "#,##0.00",
    )
    ws["D48"] = "смены × монтажники в звене × часы смены"
    ws["D48"].font = font(8, color="888888")

    style_label(ws["B49"], "Стоимость монтажа/демонтажа, ₽")
    style_result(ws["C49"], "=C48*'3. Нормы и ставки'!B12", '#,##0')
    ws["D49"] = "чел-ч × ставка монтажника с расходами"
    ws["D49"].font = font(8, color="888888")

    # ── ИТР / мастера ──
    ws.merge_cells("B50:D50")
    ws["B50"] = "Е. Мастера и ИТР (не входят в чел-часы звена)"
    ws["B50"].fill = fill(NAVY)
    ws["B50"].font = font(11, bold=True, color=WHITE)

    style_label(ws["B51"], "Мастеров на постах (чел)")
    style_result(ws["C51"], "=C25*'1. Ввод'!C30", "#,##0.00")
    ws["D51"] = "постов × мастеров на звено"
    ws["D51"].font = font(8, color="888888")

    style_label(ws["B52"], "ИТР/ПТО на постах (чел)")
    style_result(ws["C52"], "=C25*'1. Ввод'!C31", "#,##0.00")
    ws["D52"] = "постов × доля ИТР"
    ws["D52"].font = font(8, color="888888")

    style_label(ws["B53"], "Смен мастеров/ИТР (по календарю)")
    style_result(ws["C53"], "=C28", "#,##0.00")
    ws["D53"] = "работают весь срок, не только смены сварки"
    ws["D53"].font = font(8, color="888888")

    style_label(ws["B54"], "Стоимость мастеров, ₽")
    style_result(
        ws["C54"],
        "=C51*C53*'3. Нормы и ставки'!C81*'3. Нормы и ставки'!B9",
        '#,##0',
    )
    ws["D54"] = "чел × смены × ставка × коэфф. расходов"
    ws["D54"].font = font(8, color="888888")

    style_label(ws["B55"], "Стоимость ИТР, ₽")
    style_result(
        ws["C55"],
        "=C52*C53*'3. Нормы и ставки'!C82*'3. Нормы и ставки'!B9",
        '#,##0',
    )
    ws["D55"] = "чел × смены × ставка × коэфф. расходов"
    ws["D55"].font = font(8, color="888888")

    style_label(ws["B56"], "Итого мастера + ИТР, ₽")
    style_result(ws["C56"], "=C54+C55", '#,##0')
    ws["D56"] = ""
    ws["D56"].font = font(8, color="888888")

    # ── Итог всего ──
    ws.merge_cells("B58:D58")
    ws["B58"] = "Ж. ПОЛНАЯ СТОИМОСТЬ"
    ws["B58"].fill = fill(GOLD)
    ws["B58"].font = font(12, bold=True, color=NAVY)

    style_label(ws["B59"], "Сварка, ₽")
    style_result(ws["C59"], "=C30", '#,##0')

    style_label(ws["B60"], "Монтаж/демонтаж труб, ₽")
    style_result(ws["C60"], "=C49", '#,##0')

    style_label(ws["B61"], "Мастера + ИТР, ₽")
    style_result(ws["C61"], "=C56", '#,##0')

    style_label(ws["B62"], "Резерв / прочие работы, ₽")
    style_result(
        ws["C62"],
        "=(C59+C60+C61)*'1. Ввод'!C32/100",
        '#,##0',
    )
    ws["D62"] = "% из шага 5"
    ws["D62"].font = font(8, color="888888")

    style_label(ws["B63"], "ИТОГО без НДС, ₽")
    style_result(ws["C63"], "=C59+C60+C61+C62", '#,##0')
    ws["B63"].fill = fill(GREEN)
    ws["C63"].fill = fill(GREEN)
    ws["C63"].font = font(13, bold=True)

    style_label(ws["B64"], "ИТОГО с НДС 22 %, ₽")
    style_result(ws["C64"], "=C63*1.22", '#,##0')
    ws["B64"].fill = fill(GREEN)
    ws["C64"].fill = fill(GREEN)

    style_label(ws["B65"], "Чел-часов всего (сварка + монтаж/демонтаж)")
    style_result(ws["C65"], "=C20+C48", '#,##0.00')

    style_label(ws["B66"], "Людей на объекте (звено + мастера + ИТР)")
    style_result(ws["C66"], "=C27+C51+C52", '#,##0.00')

    # Г. Деньги
    ws.merge_cells("B29:D29")
    ws["B29"] = "Г. Деньги (себестоимость без НДС)"
    ws["B29"].fill = fill(NAVY)
    ws["B29"].font = font(11, bold=True, color=WHITE)

    style_label(ws["B30"], "Себестоимость работ, ₽")
    style_result(
        ws["C30"],
        "=C18*'3. Нормы и ставки'!B11+C19*'3. Нормы и ставки'!B12",
        '#,##0.00',
    )
    ws["D30"] = "ч_свар×ставка_ч_свар + ч_монт×ставка_ч_монт"
    ws["D30"].font = font(8, color="888888")

    style_label(ws["B33"], "Ставка часа сварщика")
    style_result(ws["C33"], "='3. Нормы и ставки'!B11", "#,##0.00")
    ws["D33"] = "(12000/11)×2 по умолчанию"
    ws["D33"].font = font(8, color="888888")

    style_label(ws["B34"], "Ставка часа монтажника")
    style_result(ws["C34"], "='3. Нормы и ставки'!B12", "#,##0.00")
    ws["D34"] = "(10000/11)×2 по умолчанию"
    ws["D34"].font = font(8, color="888888")

    style_label(ws["B35"], "Стоимость 1 пост·смены")
    style_result(ws["C35"], "='3. Нормы и ставки'!B16", "#,##0.00")
    ws["D35"] = "контроль: смена звена"
    ws["D35"].font = font(8, color="888888")

    # Д. Текстовый вывод под режим
    ws.merge_cells("B37:D37")
    ws["B37"] = "Д. Кратко"
    ws["B37"].fill = fill(GOLD)
    ws["B37"].font = font(11, bold=True, color=NAVY)

    style_label(ws["B38"], "Режим расчёта")
    style_result(ws["C38"], "='1. Ввод'!C24", "@")
    style_label(ws["B39"], "Итого чел-ч (сварка)")
    style_result(ws["C39"], "=C20", "#,##0.00")
    style_label(ws["B40"], "Итого постов")
    style_result(ws["C40"], "=C25", "0")
    style_label(ws["B41"], "Итого людей")
    style_result(ws["C41"], "=C27", "0")
    style_label(ws["B42"], "Итого ₽ без НДС (сварка)")
    style_result(ws["C42"], "=C30", '#,##0')
    for r in (38, 39, 40, 41, 42):
        ws.cell(r, 2).fill = fill(GREEN)
        ws.cell(r, 3).fill = fill(GREEN)

    # Пояснение — ниже всех блоков, чтобы не перекрывать ячейки
    ws.merge_cells("B68:D72")
    ws["B68"] = (
        "Цепочка формул:\n"
        "1) Норма: пучок/стыки на доске → Г4 (обварок/смену); иначе Г1–Г3\n"
        "2) Норма_эфф = норма / (k_мат × k_пол × k_доступ)  [k_объект=1 для доски]\n"
        "3) Смены_сварщика = объём / норма_эфф / k_irv\n"
        "4) Чел·ч = смены × люди_роли × часы_смены\n"
        "5) Посты = 1 или CEIL(дней_1_пост / срок)\n"
        "6) Демонтаж: обварки / норма Г5 / k_irv × монтажники\n"
        "7) Мастера/ИТР: чел × смены × ставка Г6 × коэфф. расходов\n"
        "8) ₽ = чел·ч_роли × (ставка_смены / часы × коэфф_расходов)"
    )
    ws["B68"].alignment = Alignment(wrap_text=True, vertical="top")
    ws["B68"].font = font(9, color="444444")
    ws["B68"].fill = fill(LIGHT)

    # Fix section header that was at B13 area - add label near C12
    ws["B13"] = "↳ норма из листа 3"
    ws["B13"].font = font(8, italic=True, color="888888")

    # Banner for hours block
    for r in (18, 19, 20):
        ws.cell(r, 2).fill = fill("F0F7E8")

    ws.freeze_panes = "B5"
    ws.sheet_view.showGridLines = False
    ws.sheet_properties.tabColor = "2E7D32"


def _protect(ws):
    # Без пароля: openpyxl-хэш (напр. asgard→DD2B) Excel считает битым содержимым.
    ws.protection.sheet = True
    ws.protection.enable()


def protect_input(ws):
    for row in ws.iter_rows(min_row=1, max_row=80, min_col=1, max_col=10):
        for cell in row:
            if cell.protection.locked is False:
                continue
            lock(cell)
    _protect(ws)


def protect_report(ws):
    for row in ws.iter_rows(min_row=1, max_row=80, min_col=1, max_col=6):
        for cell in row:
            lock(cell)
    _protect(ws)


def protect_norms(ws):
    for row in ws.iter_rows(min_row=1, max_row=80, min_col=1, max_col=8):
        for cell in row:
            if cell.protection.locked is False:
                continue
            lock(cell)
    _protect(ws)


if __name__ == "__main__":
    build()
