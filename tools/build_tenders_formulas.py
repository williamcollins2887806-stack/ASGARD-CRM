#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Excel по 8 тендерам — ЖИВЫЕ ФОРМУЛЫ, а не вбитые числа.

── Зачем переделывать ───────────────────────────────────────────────────
Прошлый файл был снимком: числа вбиты, править нечего. РП просит другое:
«сделай на формулах, чтобы я мог поправить и рядом написать почему, и всё
пересчиталось».

── Что внутри листа ─────────────────────────────────────────────────────
  1. ПАРАМЕТРЫ (жёлтые) — ставки, смены, коэффициенты. Меняете — всё едет.
  2. ВЕДОМОСТЬ РАБОТ — объём и норма (жёлтые), чел·ч считается формулой
     `= объём × норма`. Рядом колонка «Почему так» — свободный текст.
  3. ПРОВЕРКА СРОКА — срок пересчитывается из часов и состава:
     `= чел·ч ÷ (исполнители × смены × производительные часы)`.
  4. БРИГАДА — люди и смены (жёлтые), чел·смены и суммы формулами.
  5. СМЕТА — вся цепочка A→R формулами (ФОТ, налоги, накладные, наценка,
     НДС, маржа, чистая прибыль).
  6. Колонки «На проде» и «Δ» — что было до правки. По ним видно, что
     именно поменялось, и это можно внести обратно на прод.

── Почему это работает без сервера ──────────────────────────────────────
Формулы повторяют `src/services/asgard-smeta.js` один в один:
  ФОТ = Σ(чел·смены × ставка)
  база налога = ФОТ + пайковые
  прямые = персонал + текущие + командировочные + транспорт + материалы + G + H
  с/с = прямые × (1 + накладные) × (1 + непредвиденные)
  цена = материалы×нац.мат + оборуд + (с/с − материалы − оборуд)×наценка
Расхождение с прод-числом проверяется колонкой Δ на старте: если 0 — формулы
верны, и любая правка РП считается той же арифметикой, что на сервере.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

from openpyxl import Workbook  # noqa: E402
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side  # noqa: E402
from openpyxl.utils import get_column_letter  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "docs-output" / "tenders8-norms.json"
OUT = ROOT / "docs-output" / "tenders8-formulas.xlsx"

LOSS_MIN = 165.0
CAT_LABEL = {
    "ground": "Земля (открытая площадка)",
    "ground_hard": "Земля, тяжёлые условия",
    "mlsp": "МЛСП",
    "warehouse": "Склад",
}

# Стили
H_FILL = PatternFill("solid", fgColor="1F3864")
H_FONT = Font(color="FFFFFF", bold=True, size=9)
SEC_FILL = PatternFill("solid", fgColor="D6DCE4")
SEC_FONT = Font(bold=True, size=11)
IN_FILL = PatternFill("solid", fgColor="FFF2CC")      # жёлтый = можно править
CALC_FILL = PatternFill("solid", fgColor="E2EFDA")    # зелёный = считается
WHY_FILL = PatternFill("solid", fgColor="FCE4D6")     # оранжевый = «почему»
TOTAL_FILL = PatternFill("solid", fgColor="DDEBF7")
THIN = Side(style="thin", color="BFBFBF")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
MONEY = "#,##0.00"
NUM2 = "#,##0.00"
NUM1 = "#,##0.0"


def num(v, d=0.0):
    try:
        n = float(v)
        return n if n == n else d
    except (TypeError, ValueError):
        return d


def style(cell, *, fill=None, bold=False, fmt=None, wrap=False, size=None, italic=False):
    if fill is not None:
        cell.fill = fill
    if bold:
        cell.font = Font(bold=True, size=size or 10, italic=italic)
    elif size or italic:
        cell.font = Font(size=size or 10, italic=italic)
    if fmt:
        cell.number_format = fmt
    if wrap:
        cell.alignment = Alignment(wrap_text=True, vertical="top")
    cell.border = BORDER
    return cell


def head(ws, row, cols):
    for i, (title, w) in enumerate(cols, start=1):
        c = ws.cell(row=row, column=i, value=title)
        c.fill = H_FILL
        c.font = H_FONT
        c.alignment = Alignment(wrap_text=True, vertical="center", horizontal="center")
        c.border = BORDER
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.row_dimensions[row].height = 32


def section(ws, row, title, span=11):
    c = ws.cell(row=row, column=1, value=title)
    c.font = SEC_FONT
    c.fill = SEC_FILL
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=span)
    c.alignment = Alignment(vertical="center")
    ws.row_dimensions[row].height = 20
    return row + 1


def build_tender(wb, d):
    tid = d.get("tid")
    pos = d.get("positions") or []
    crew = d.get("crew") or {}
    roles = crew.get("roles") or []
    p = d.get("params") or {}
    t = d.get("smeta") or {}
    rows = d.get("rows") or []

    ws = wb.create_sheet(f"{tid}")
    ws.sheet_view.showGridLines = False
    A = {}  # адреса ячеек, на которые ссылаются формулы
    r = 1

    # ── 0. Шапка ───────────────────────────────────────────────────────────
    ws.cell(row=r, column=1, value=f"ТЕНДЕР #{tid} — живой расчёт (правьте жёлтые ячейки)")
    ws.cell(row=r, column=1).font = Font(bold=True, size=14)
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=9)
    r += 1
    ws.cell(row=r, column=1,
            value="Жёлтое — вводите. Зелёное — считается формулой, не трогайте. "
                  "Оранжевое — «почему так»: пишите причину, она сохранится.")
    ws.cell(row=r, column=1).font = Font(italic=True, size=9, color="7F7F7F")
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=9)
    r += 2

    for label, val in [
        ("Заказчик", str(d.get("customer") or d.get("tender_customer") or "—")),
        ("Работы", str(d.get("title") or d.get("tender_title") or "—")[:160]),
        ("Категория объекта", CAT_LABEL.get(str(d.get("site_category") or ""), "—")),
    ]:
        ws.cell(row=r, column=1, value=label).font = Font(bold=True, size=9)
        ws.cell(row=r, column=1).fill = SEC_FILL
        c = ws.cell(row=r, column=2, value=val)
        ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=9)
        c.alignment = Alignment(wrap_text=True, vertical="center")
        r += 1
    r += 1

    # ── 1. Параметры (ввод) ────────────────────────────────────────────────
    r = section(ws, r, "1. ПАРАМЕТРЫ РАСЧЁТА — меняйте жёлтые, всё пересчитается", 9)
    head(ws, r, [("Параметр", 34), ("Значение", 14), ("Ед.", 10),
                 ("Что это / откуда", 56), ("", 2), ("", 2), ("", 2), ("", 2), ("", 2)])
    r += 1

    PARAMS = [
        ("work_days", "Срок работ", "сут", "Из расчёта: чел·ч ÷ (исполнители × смены × 9,25 ч)", NUM2),
        ("shifts_per_day", "Смен в сутки", "смен", "Режим объекта: 1 или 2", "0.#"),
        ("shift_hours", "Длина смены", "ч", "Полная смена, включая обед и ПЗР", "0.#"),
        ("loss_min", "Потери внутри смены", "мин", "Обед 60 + ПЗР 30 + перекуры 30 + пересменка 45 = 165", "0"),
        ("rate_worker", "Ставка рабочего", "₽/смена", "Тарифная сетка по категории объекта", MONEY),
        ("rate_master", "Ставка мастера", "₽/смена", "Тарифная сетка по категории объекта", MONEY),
        ("rate_itr", "Ставка ИТР / РП", "₽/смена", "ИТР работает 1 смену в сутки", MONEY),
        ("rate_road", "Ставка дня дороги", "₽/чел", "Оплата за день в пути", MONEY),
        ("meals", "Пайковые", "₽/чел·дн", "Входят в базу налога на ФОТ", MONEY),
        ("lodging", "Проживание", "₽/чел·ночь", "НЕ входит в базу налога (компенсация расходов)", MONEY),
        ("siz", "СИЗ + спецодежда", "₽/чел", "На человека на проект", MONEY),
        ("road_days", "Дорога в одну сторону", "сут", "Умножается на 2 (туда и обратно)", "0.#"),
        ("mob_days", "Мобилизация / демобилизация", "сут", "На каждый выезд", "0.#"),
        ("trip_count", "Выездов бригады", "шт", "Сколько раз бригада едет на объект", "0.#"),
        ("fot_tax", "Налог на ФОТ", "доля", "0,55 = 55 % (взносы + НДФЛ)", "0.##%"),
        ("overhead", "Накладные расходы", "доля", "От прямых затрат", "0.##%"),
        ("contingency", "Непредвиденные", "доля", "От прямых + накладных", "0.##%"),
        ("markup", "Наценка", "×", "К себестоимости (без материалов и оборудования)", "0.00"),
        ("material_markup", "Наценка на материал", "×", "Отдельная, обычно ниже", "0.00"),
        ("vat", "НДС", "доля", "Действующая ставка 2026 — 22 %", "0.##%"),
        ("income_tax", "Налог на прибыль", "доля", "Для расчёта чистой прибыли", "0.##%"),
    ]
    prod_defaults = {
        "loss_min": LOSS_MIN,
        "trip_count": 1,
    }
    for key, label, unit, note, fmt in PARAMS:
        ws.cell(row=r, column=1, value=label)
        val = p.get(key)
        if val is None:
            val = prod_defaults.get(key, 0)
        c = ws.cell(row=r, column=2, value=num(val))
        style(c, fill=IN_FILL, fmt=fmt)
        ws.cell(row=r, column=3, value=unit)
        n = ws.cell(row=r, column=4, value=note)
        n.alignment = Alignment(wrap_text=True, vertical="center")
        n.font = Font(size=9, color="595959")
        A[key] = f"$B${r}"
        r += 1
    r += 1

    # ── 2. Ведомость работ ─────────────────────────────────────────────────
    r = section(ws, r, "2. ВЕДОМОСТЬ РАБОТ — объём и норма жёлтые, чел·ч считается формулой", 9)
    head(ws, r, [("№", 4), ("Работа", 46), ("Объём", 10), ("Ед.", 7),
                 ("Норма, чел·ч/ед", 13), ("Шифр / основание", 26),
                 ("Чел·ч (формула)", 12), ("Чел·ч (на проде)", 13),
                 ("Почему так (пишите здесь)", 52)])
    r += 1
    works_first = r

    for i, x in enumerate(pos, start=1):
        mh_prod = num(x.get("mh"))
        code = str(x.get("norm_code") or "")
        mode = str(x.get("labor_mode") or "")
        vol = num(x.get("volume"))

        ws.cell(row=r, column=1, value=i)
        ws.cell(row=r, column=2, value=str(x.get("name") or "")[:170]).alignment = Alignment(wrap_text=True, vertical="top")
        cv = ws.cell(row=r, column=3, value=vol)
        style(cv, fill=IN_FILL, fmt="#,##0.###")
        ws.cell(row=r, column=4, value=str(x.get("unit") or ""))

        # Норма на единицу: из чел·ч и объёма (как посчитал сервер).
        norm_per = (mh_prod / vol) if vol else mh_prod
        cn = ws.cell(row=r, column=5, value=round(norm_per, 6))
        style(cn, fill=IN_FILL, fmt="0.#####")

        src = str(x.get("norm_source") or "") or ("вручную" if mode == "hours" else "—")
        ws.cell(row=r, column=6, value=src[:110]).alignment = Alignment(wrap_text=True, vertical="top")

        # ГЛАВНАЯ формула: чел·ч = объём × норма.
        cm = ws.cell(row=r, column=7, value=f"=ROUND(C{r}*E{r},3)")
        style(cm, fill=CALC_FILL, fmt=NUM2, bold=True)

        cp = ws.cell(row=r, column=8, value=round(mh_prod, 3))
        style(cp, fmt=NUM2)

        note = str(x.get("norm_note") or "")
        cw = ws.cell(row=r, column=9, value=note[:400])
        style(cw, fill=WHY_FILL, wrap=True)
        r += 1

    works_last = r - 1
    # Итог часов
    ws.cell(row=r, column=2, value="ИТОГО трудоёмкость (только исполнители)")
    style(ws.cell(row=r, column=2), bold=True, fill=TOTAL_FILL)
    style(ws.cell(row=r, column=3), fill=TOTAL_FILL)
    style(ws.cell(row=r, column=4), fill=TOTAL_FILL)
    style(ws.cell(row=r, column=5), fill=TOTAL_FILL)
    style(ws.cell(row=r, column=6), fill=TOTAL_FILL)
    ct = ws.cell(row=r, column=7, value=f"=ROUND(SUM(G{works_first}:G{works_last}),2)")
    style(ct, fill=CALC_FILL, bold=True, fmt=NUM2)
    cp = ws.cell(row=r, column=8, value=f"=ROUND(SUM(H{works_first}:H{works_last}),2)")
    style(cp, fill=TOTAL_FILL, fmt=NUM2)
    ws.cell(row=r, column=9, value="Мастер и ИТР в эти часы НЕ входят").font = Font(italic=True, size=9)
    A["mh_total"] = f"$G${r}"
    A["mh_prod_total"] = f"$H${r}"
    ws.cell(row=r, column=9).fill = TOTAL_FILL
    r += 2

    # ── 3. Бригада ─────────────────────────────────────────────────────────
    r = section(ws, r, "3. БРИГАДА — люди и смены жёлтые, чел·смены считаются формулой", 9)
    head(ws, r, [("Роль", 26), ("Код", 13), ("Чел. В СМЕНУ", 12), ("Смен/сут", 10),
                 ("Чел·смен", 12), ("Ставка ₽/смена", 14), ("Сумма ₽", 14),
                 ("В трудоёмкость?", 13), ("Почему так (пишите здесь)", 40)])
    r += 1
    crew_first = r

    a_rows = {str(x.get("code")): x for x in rows
              if str(x.get("section")) == "A" and x.get("kind") == "line"}

    # Роли из карточки + строки A5/A6/A7 (они не роли, но деньги)
    ROLE_HINT = {
        "itr": "ИТР — 1 смена в сутки при любом режиме",
        "master": "Мастер — по сменам объекта",
        "worker": "Слесарь — исполнитель, в трудоёмкости",
        "welder": "Сварщик — исполнитель, в трудоёмкости",
        "insulator": "Изолировщик — исполнитель",
        "assembler": "Монтажник — исполнитель",
        "observer": "Наблюдающий (ОЗП) — не в трудоёмкости",
        "safety": "Специалист ОТ — не в трудоёмкости",
        "chemist": "Химик — исполнитель",
        "pto": "ПТО — не в трудоёмкости",
        "driver": "Водитель",
    }
    NON_EXEC = ("itr", "master", "safety", "pto", "observer")

    for role in roles:
        code = str(role.get("role_code") or "")
        cnt = num(role.get("count"))
        spd = role.get("shifts_per_day")
        spd = num(spd) if spd else num(p.get("shifts_per_day"), 1)
        rate = {"itr": num(p.get("rate_itr")), "master": num(p.get("rate_master"))}.get(
            code, num(p.get("rate_worker")))

        ws.cell(row=r, column=1, value=str(role.get("role") or ""))
        ws.cell(row=r, column=2, value=code)
        c1 = ws.cell(row=r, column=3, value=cnt)
        style(c1, fill=IN_FILL, fmt="0")
        c2 = ws.cell(row=r, column=4, value=spd)
        style(c2, fill=IN_FILL, fmt="0.#")
        c3 = ws.cell(row=r, column=5, value=f"=ROUND(C{r}*D{r}*{A['work_days']},3)")
        style(c3, fill=CALC_FILL, fmt=NUM2, bold=True)
        c4 = ws.cell(row=r, column=6, value=rate)
        style(c4, fill=IN_FILL, fmt=MONEY)
        c5 = ws.cell(row=r, column=7, value=f"=ROUND(E{r}*F{r},2)")
        style(c5, fill=CALC_FILL, fmt=MONEY)
        ws.cell(row=r, column=8, value="нет" if code in NON_EXEC else "да")
        hint = ROLE_HINT.get(code, "")
        c6 = ws.cell(row=r, column=9, value=hint)
        style(c6, fill=WHY_FILL, wrap=True)
        r += 1

    # Строки A5/A6/A7 — не роли, но в ФОТ входят
    EXTRA = [("A5", "Подготовка на складе", "склад: подготовка оборудования к выезду"),
             ("A6", "Дни дороги", "по людям и заездам"),
             ("A7", "Непроизводственные операции", "наряды, переходы, обвязка")]
    for code, nm, hint in EXTRA:
        src = a_rows.get(code) or {}
        qty = num(src.get("qty"))
        rate = num(src.get("price"))
        ws.cell(row=r, column=1, value=nm)
        ws.cell(row=r, column=2, value=code)
        ws.cell(row=r, column=3, value="")
        ws.cell(row=r, column=4, value="")
        cq = ws.cell(row=r, column=5, value=qty)
        style(cq, fill=IN_FILL, fmt=NUM2)
        cr = ws.cell(row=r, column=6, value=rate)
        style(cr, fill=IN_FILL, fmt=MONEY)
        cs = ws.cell(row=r, column=7, value=f"=ROUND(E{r}*F{r},2)")
        style(cs, fill=CALC_FILL, fmt=MONEY)
        ws.cell(row=r, column=8, value="нет")
        c6 = ws.cell(row=r, column=9, value=hint)
        style(c6, fill=WHY_FILL, wrap=True)
        r += 1

    crew_last = r - 1
    ws.cell(row=r, column=1, value="ФОТ, итого")
    style(ws.cell(row=r, column=1), bold=True, fill=TOTAL_FILL)
    for ci in range(2, 7):
        style(ws.cell(row=r, column=ci), fill=TOTAL_FILL)
    cf = ws.cell(row=r, column=7, value=f"=ROUND(SUM(G{crew_first}:G{crew_last}),2)")
    style(cf, fill=CALC_FILL, bold=True, fmt=MONEY)
    ws.cell(row=r, column=8, value="").fill = TOTAL_FILL
    ws.cell(row=r, column=9, value="").fill = TOTAL_FILL
    A["fot"] = f"$G${r}"
    r += 2

    # ── 4. Проверка срока ──────────────────────────────────────────────────
    r = section(ws, r, "4. ПРОВЕРКА СРОКА — сходится ли состав с объёмом работ", 9)
    head(ws, r, [("Показатель", 34), ("Значение", 14), ("Ед.", 10),
                 ("Формула / объяснение", 62), ("", 2), ("", 2), ("", 2), ("", 2), ("", 2)])
    r += 1

    # Исполнители = сумма «Чел. В СМЕНУ» по ролям, кроме не-исполнителей.
    # Считаем формулой через SUMIF по колонке «В трудоёмкость?».
    c = ws.cell(row=r, column=1, value="Исполнителей в смене")
    c2 = ws.cell(row=r, column=2,
                 value=f'=SUMIF($H${crew_first}:$H${crew_last},"да",$C${crew_first}:$C${crew_last})')
    style(c2, fill=CALC_FILL, fmt="0", bold=True)
    ws.cell(row=r, column=3, value="чел")
    ws.cell(row=r, column=4, value="Слесари, сварщики, монтажники — все, кто делает работу руками")
    A["exec"] = f"$B${r}"
    r += 1

    c = ws.cell(row=r, column=1, value="Людей в сутки")
    c2 = ws.cell(row=r, column=2, value=f"=ROUND({A['exec']}*{A['shifts_per_day']},2)")
    style(c2, fill=CALC_FILL, fmt="0.##")
    ws.cell(row=r, column=3, value="чел")
    ws.cell(row=r, column=4, value="Исполнители × смены. При 2 сменах людей вдвое больше")
    r += 1

    c = ws.cell(row=r, column=1, value="Производительных часов в сутки")
    c2 = ws.cell(row=r, column=2,
                 value=f"=ROUND(({A['shift_hours']}-{A['loss_min']}/60)*{A['shifts_per_day']},3)")
    style(c2, fill=CALC_FILL, fmt=NUM2)
    ws.cell(row=r, column=3, value="ч")
    ws.cell(row=r, column=4, value="(длина смены − потери) × смены. Потери: обед, ПЗР, перекуры")
    A["hnet_day"] = f"$B${r}"
    r += 1

    c = ws.cell(row=r, column=1, value="Срок по объёму работ")
    c2 = ws.cell(row=r, column=2,
                 value=f"=IF(AND({A['exec']}>0,{A['mh_total']}>0),ROUND({A['mh_total']}/({A['exec']}*{A['hnet_day']}),2),0)")
    style(c2, fill=CALC_FILL, fmt=NUM2, bold=True)
    ws.cell(row=r, column=3, value="сут")
    ws.cell(row=r, column=4, value="Чел·ч ÷ (исполнители × производительные часы в сутки)")
    A["days_calc"] = f"$B${r}"
    r += 1

    c = ws.cell(row=r, column=1, value="Расхождение со сроком в параметрах")
    c2 = ws.cell(row=r, column=2,
                 value=f"=IF({A['days_calc']}>0,ROUND(({A['work_days']}-{A['days_calc']})/{A['days_calc']},4),0)")
    style(c2, fill=CALC_FILL, fmt="0.0%", bold=True)
    ws.cell(row=r, column=3, value="%")
    ws.cell(row=r, column=4, value="0 % — норма. Больше 5 % — состав и срок не согласованы")
    r += 1

    c = ws.cell(row=r, column=1, value="Вердикт")
    c2 = ws.cell(row=r, column=2,
                 value=f'=IF(ABS({A["days_calc"]}-{A["work_days"]})<=MAX(0.5,{A["work_days"]}*0.05),'
                       f'"СХОДИТСЯ","ПРОВЕРИТЬ")')
    style(c2, fill=CALC_FILL, bold=True)
    ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=4)
    r += 2

    # ── 5. Смета ───────────────────────────────────────────────────────────
    r = section(ws, r, "5. СМЕТА — вся цепочка формулами (как считает сервер)", 9)
    head(ws, r, [("Раздел", 34), ("Сумма ₽ (формула)", 16), ("", 10),
                 ("Как считается", 62), ("", 2), ("", 2), ("", 2), ("", 2), ("", 2)])
    r += 1

    # Суммы B/C/D/E/G/H берём формулами из строк сметы — их проще положить
    # справочно ниже, а здесь посчитать SUM по ним. Чтобы не плодить блоки,
    # берём исходные значения из прод-сметы (это деньги, не трудозатраты):
    # их РП правит в карточке, не в Excel. Здесь они — база для цепочки.
    def add(label, formula, how, fmt=MONEY, fill=None, bold=False, key=None):
        nonlocal r
        ws.cell(row=r, column=1, value=label)
        c = ws.cell(row=r, column=2, value=formula)
        style(c, fill=fill or CALC_FILL, fmt=fmt, bold=bold)
        ws.cell(row=r, column=3, value="₽")
        h = ws.cell(row=r, column=4, value=how)
        h.alignment = Alignment(wrap_text=True, vertical="center")
        h.font = Font(size=9, color="595959")
        if key:
            A[key] = f"$B${r}"
        r += 1

    # Вводные суммы разделов — жёлтые, потому что это данные, не формулы.
    ws.cell(row=r, column=1, value="Текущие расходы (B: СИЗ, амортизация, расходники)")
    cB = ws.cell(row=r, column=2, value=num(t.get("current")))
    style(cB, fill=IN_FILL, fmt=MONEY)
    ws.cell(row=r, column=3, value="₽")
    ws.cell(row=r, column=4, value="Из карточки: раздел B. Правится в просчёте").font = Font(size=9, color="595959")
    A["B"] = f"$B${r}"
    r += 1

    ws.cell(row=r, column=1, value="Командировочные (C: пайковые, проживание, ожидание)")
    cC = ws.cell(row=r, column=2, value=num(t.get("travel")))
    style(cC, fill=IN_FILL, fmt=MONEY)
    ws.cell(row=r, column=3, value="₽")
    ws.cell(row=r, column=4, value="Из карточки: раздел C").font = Font(size=9, color="595959")
    A["C"] = f"$B${r}"
    r += 1

    ws.cell(row=r, column=1, value="Транспорт (D)")
    cD = ws.cell(row=r, column=2, value=num(t.get("transport")))
    style(cD, fill=IN_FILL, fmt=MONEY)
    ws.cell(row=r, column=3, value="₽")
    ws.cell(row=r, column=4, value="Из карточки: раздел D").font = Font(size=9, color="595959")
    A["D"] = f"$B${r}"
    r += 1

    ws.cell(row=r, column=1, value="Материалы и реагенты (E)")
    cE = ws.cell(row=r, column=2, value=num(t.get("materials")))
    style(cE, fill=IN_FILL, fmt=MONEY)
    ws.cell(row=r, column=3, value="₽")
    ws.cell(row=r, column=4, value="Из карточки: раздел E").font = Font(size=9, color="595959")
    A["E"] = f"$B${r}"
    r += 1

    ws.cell(row=r, column=1, value="Закупка оборудования (G, доля в с/с)")
    cG = ws.cell(row=r, column=2, value=num(t.get("equipment_purchase")))
    style(cG, fill=IN_FILL, fmt=MONEY)
    ws.cell(row=r, column=3, value="₽")
    ws.cell(row=r, column=4, value="Из карточки: раздел G. Наценка не начисляется (1:1)").font = Font(size=9, color="595959")
    A["G"] = f"$B${r}"
    r += 1

    ws.cell(row=r, column=1, value="Аренда техники (H)")
    cH = ws.cell(row=r, column=2, value=num(t.get("equipment_rental")))
    style(cH, fill=IN_FILL, fmt=MONEY)
    ws.cell(row=r, column=3, value="₽")
    ws.cell(row=r, column=4, value="Из карточки: раздел H. Наценка не начисляется (1:1)").font = Font(size=9, color="595959")
    A["H"] = f"$B${r}"
    r += 1

    # Пайковые (часть базы налога)
    ws.cell(row=r, column=1, value="Пайковые, для базы налога (C1)")
    per_diem = 0.0
    for x in rows:
        if str(x.get("code")) in ("C1", "C3"):
            per_diem += num(x.get("sum"))
    cP = ws.cell(row=r, column=2, value=per_diem)
    style(cP, fill=IN_FILL, fmt=MONEY)
    ws.cell(row=r, column=3, value="₽")
    ws.cell(row=r, column=4, value="Пайковые + ожидание: облагаются как ФОТ").font = Font(size=9, color="595959")
    A["perdiem"] = f"$B${r}"
    r += 1
    r += 1

    # Цепочка
    add("ФОТ", f"={A['fot']}", "Сумма по разделу A (бригада выше)", key="fot2", fill=TOTAL_FILL, bold=True)
    add("Налог / взносы на ФОТ", f"=ROUND(({A['fot']}+{A['perdiem']})*{A['fot_tax']},2)",
        "=(ФОТ + пайковые) × ставка налога", key="fot_tax")
    add("Персонал, итого", f"=ROUND({A['fot']}+{A['fot_tax']},2)",
        "ФОТ + налог", key="personnel", fill=TOTAL_FILL, bold=True)
    add("Оборудование и техника (G+H)", f"=ROUND({A['G']}+{A['H']},2)",
        "Закупка + аренда, 1:1 без наценки", key="equip")
    add("ПРЯМЫЕ ЗАТРАТЫ", f"=ROUND({A['personnel']}+{A['B']}+{A['C']}+{A['D']}"
                        f"+{A['E']}+{A['equip']},2)",
        "Персонал + B + C + D + E + G + H", key="direct", fill=TOTAL_FILL, bold=True)
    add("+ Накладные", f"=ROUND({A['direct']}*{A['overhead']},2)", "Прямые × доля накладных", key="overhead")
    add("+ Непредвиденные", f"=ROUND(({A['direct']}+{A['overhead']})*{A['contingency']},2)",
        "(Прямые + накладные) × доля непредвиденных", key="cont")
    add("СЕБЕСТОИМОСТЬ", f"=ROUND({A['direct']}+{A['overhead']}+{A['cont']},2)",
        "Прямые + накладные + непредвиденные", key="cost", fill=TOTAL_FILL, bold=True)
    add("Цена без НДС",
        f"=ROUND({A['E']}*{A['material_markup']}+{A['equip']}"
        f"+({A['cost']}-{A['E']}-{A['equip']})*{A['markup']},2)",
        "Материалы×нац.мат + оборудование + (с/с − материалы − оборуд)×наценка",
        key="price", fill=TOTAL_FILL, bold=True)
    add("НДС", f"=ROUND({A['price']}*{A['vat']},2)", "Цена без НДС × ставка НДС", key="vat_amt")
    add("ЦЕНА С НДС", f"=ROUND({A['price']}+{A['vat_amt']},2)", "Цена без НДС + НДС",
        key="price_vat", fill=TOTAL_FILL, bold=True)
    add("Маржа", f"=ROUND({A['price']}-{A['cost']},2)", "Цена без НДС − себестоимость", key="margin")
    add("Налог на прибыль", f"=IF({A['margin']}>0,ROUND({A['margin']}*{A['income_tax']},2),0)",
        "Маржа × ставка (0, если маржи нет)", key="itax")
    add("ЧИСТАЯ ПРИБЫЛЬ", f"=ROUND({A['margin']}-{A['itax']},2)", "Маржа − налог на прибыль",
        key="net", fill=TOTAL_FILL, bold=True)
    r += 1

    # ── 6. Сверка с продом ────────────────────────────────────────────────
    r = section(ws, r, "6. СВЕРКА С ПРОДОМ — если тут нули, формулы повторяют сервер", 9)
    head(ws, r, [("Показатель", 34), ("В Excel", 16), ("На проде", 16),
                 ("Δ", 14), ("Что значит расхождение", 56),
                 ("", 2), ("", 2), ("", 2), ("", 2)])
    r += 1

    CHECKS = [
        ("Трудоёмкость, чел·ч", f"={A['mh_total']}", num(t.get("man_hours")), NUM2),
        ("ФОТ, ₽", f"={A['fot2']}", num(t.get("fot")), MONEY),
        ("Себестоимость, ₽", f"={A['cost']}", num(t.get("cost")), MONEY),
        ("Цена без НДС, ₽", f"={A['price']}", num(t.get("price_no_vat")), MONEY),
        ("Цена с НДС, ₽", f"={A['price_vat']}", num(t.get("price_with_vat")), MONEY),
    ]
    for label, formula, prod_val, fmt in CHECKS:
        ws.cell(row=r, column=1, value=label)
        c1 = ws.cell(row=r, column=2, value=formula)
        style(c1, fill=CALC_FILL, fmt=fmt)
        c2 = ws.cell(row=r, column=3, value=prod_val)
        style(c2, fmt=fmt)
        c3 = ws.cell(row=r, column=4, value=f"=ROUND(B{r}-C{r},2)")
        style(c3, fill=CALC_FILL, fmt=fmt, bold=True)
        h = ws.cell(row=r, column=5,
                    value="0 — формула верна. Не 0 — правка РП изменила расчёт, "
                          "нужно внести на прод")
        h.alignment = Alignment(wrap_text=True, vertical="center")
        h.font = Font(size=9, color="595959")
        r += 1

    ws.freeze_panes = "A5"
    ws.sheet_properties.tabColor = "1F3864"
    return ws


def build_summary(wb, data):
    ws = wb.create_sheet("Сводка", 0)
    ws.sheet_view.showGridLines = False
    ws.cell(row=1, column=1, value="ВОСЕМЬ ТЕНДЕРОВ — живой расчёт с формулами")
    ws.cell(row=1, column=1).font = Font(bold=True, size=14)
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=8)
    ws.cell(row=2, column=1,
            value="Каждый лист считается сам: правьте жёлтые ячейки, зелёные пересчитаются. "
                  "Секция 6 на листе покажет, разошлось ли с продом.")
    ws.cell(row=2, column=1).font = Font(italic=True, size=9, color="7F7F7F")
    ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=8)

    head(ws, 4, [("Тендер", 10), ("Заказчик", 28), ("Работ", 8),
                 ("Трудоёмкость, чел·ч", 18), ("Срок, сут", 12),
                 ("Исполнителей", 13), ("Себестоимость ₽", 17), ("Цена без НДС ₽", 17)])
    r = 5
    for d in data:
        tid = d.get("tid")
        pos = d.get("positions") or []
        crew = (d.get("crew") or {}).get("roles") or []
        p = d.get("params") or {}
        t = d.get("smeta") or {}
        direct = sum(num(x.get("count")) for x in crew
                     if str(x.get("role_code")) not in ("itr", "master", "safety", "pto", "observer"))
        mh = sum(num(x.get("mh")) for x in pos)
        vals = [
            f"#{tid}",
            str(d.get("customer") or d.get("tender_customer") or "—")[:40],
            len(pos),
            round(mh, 1),
            round(num(p.get("work_days")), 2),
            direct,
            num(t.get("cost")),
            num(t.get("price_no_vat")),
        ]
        for ci, v in enumerate(vals, start=1):
            c = ws.cell(row=r, column=ci, value=v)
            style(c, wrap=(ci == 2))
            if ci in (4,):
                c.number_format = NUM1
            if ci in (5,):
                c.number_format = NUM2
            if ci in (7, 8):
                c.number_format = "#,##0"
        r += 1

    r += 1
    ws.cell(row=r, column=1, value="Что значит «чел·ч» и как считается").font = Font(bold=True, size=11)
    r += 1
    NOTES = [
        "Чел·часы — ТОЛЬКО исполнители: слесарь, сварщик, монтажник, изолировщик, химик.",
        "Мастер, ИТР и наблюдающий в трудоёмкость НЕ входят. Они в сроке и ФОТ (раздел A).",
        "ИТР = срок × 1 смена × ставка ИТР (одна смена в сутки при любом режиме объекта).",
        "Мастер = срок × смены объекта × ставка мастера.",
        "Формула трудоёмкости: объём × норма (чел·ч/ед). На листе — колонка G.",
        "Срок = чел·ч ÷ (исполнителей в смену × смены × производительные часы смены).",
        "Производительные часы = длина смены − 165 мин потерь (обед, ПЗР, перекуры, пересменка).",
        "Людей в сутки = исполнители в смену × смены. 8 слесарей при 2 сменах = 16 человек.",
    ]
    for txt in NOTES:
        c = ws.cell(row=r, column=1, value=txt)
        ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
        c.alignment = Alignment(wrap_text=True, vertical="top")
        r += 1

    ws.freeze_panes = "A5"
    return ws


def main() -> int:
    if not SRC.exists():
        print("нет снимка данных:", SRC)
        return 1
    data = json.loads(SRC.read_text(encoding="utf-8"))
    data.sort(key=lambda x: x.get("tid") or 0)

    wb = Workbook()
    wb.remove(wb.active)
    build_summary(wb, data)
    for d in data:
        build_tender(wb, d)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    wb.save(OUT)
    print(f"готово: {OUT}")
    print(f"листов: {len(wb.sheetnames)} — Сводка + {len(data)} тендеров")
    print("формулы: чел·ч=объём×норма, срок из часов и состава, вся цепочка A→R")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
