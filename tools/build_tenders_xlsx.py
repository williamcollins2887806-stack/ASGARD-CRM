#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Собирает Excel: лист на тендер — работы, формула трудоёмкости, бригада, заезды.

Читает снимок docs-output/Тендеры-8-нормы-и-трудоемкость.json (его пишет
export_tenders_xlsx_data.py с прода) и разворачивает в 8 листов.

Главное требование РП: «по каждой позиции видеть, КАК посчитана
трудоёмкость». Поэтому в блоке работ отдельные колонки:
  объём | единица | норма (что за норма) | шифр ГЭСН | формула | чел·ч
и подпись, что чел·ч — только исполнители.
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
OUT = ROOT / "docs-output" / "tenders8-norms-and-labor.xlsx"

LOSS_MIN = 165
CAT_LABEL = {
    "ground": "Земля (открытая площадка)",
    "ground_hard": "Земля, тяжёлые условия",
    "mlsp": "МЛСП",
    "warehouse": "Склад",
}

H_FILL = PatternFill("solid", fgColor="1F3864")
H_FONT = Font(color="FFFFFF", bold=True, size=10)
SEC_FILL = PatternFill("solid", fgColor="D6DCE4")
SEC_FONT = Font(bold=True, size=11)
WARN_FILL = PatternFill("solid", fgColor="FFF2CC")
OK_FILL = PatternFill("solid", fgColor="E2EFDA")
THIN = Side(style="thin", color="BFBFBF")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)


def num(v, d=0.0):
    try:
        n = float(v)
        return n if n == n else d
    except (TypeError, ValueError):
        return d


def fmt_money(v):
    return round(num(v), 2)


def header_row(ws, row, headers, widths):
    for i, (h, w) in enumerate(zip(headers, widths), start=1):
        c = ws.cell(row=row, column=i, value=h)
        c.fill = H_FILL
        c.font = H_FONT
        c.alignment = Alignment(wrap_text=True, vertical="center", horizontal="center")
        c.border = BORDER
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.row_dimensions[row].height = 34


def section(ws, row, title, span=9):
    c = ws.cell(row=row, column=1, value=title)
    c.font = SEC_FONT
    c.fill = SEC_FILL
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=span)
    c.alignment = Alignment(vertical="center")
    ws.row_dimensions[row].height = 20
    return row + 1


def norm_info(p):
    """Что за норма: человеческое описание + шифр + база."""
    code = p.get("norm_code") or (p.get("norm") or {}).get("code") or ""
    src = str(p.get("norm_source") or "")
    # Шифр ГЭСН ищем в тексте источника или в самом коде.
    gesn = ""
    for token in ("ГЭСНр", "ГЭСНм", "ГЭСН", "ОЕР", "ЕНиР"):
        if token in src:
            idx = src.find(token)
            gesn = src[idx:idx + 22].split("·")[0].strip()
            break
    basis = str(p.get("norm_basis") or (p.get("norm") or {}).get("basis") or "")
    label = src.split("·")[0].strip() if src else (code or "норма не задана")
    return code, label, gesn, basis


def formula_text(p, params):
    """Формула расчёта трудоёмкости человеческим языком."""
    mode = str(p.get("labor_mode") or "")
    mh = num(p.get("mh"))
    vol = num(p.get("volume"))
    unit = str(p.get("unit") or "")
    code = str(p.get("norm_code") or "")
    if mode == "hours" or (not code and mh > 0):
        return f"введено вручную: {mh:.0f} чел·ч (нормы нет)"
    if "magnetite" in code:
        return (f"{vol:.0f} труб × 30 мин × (L/4 м) = {mh:.0f} чел·ч\n"
                f"магнетит Fe3O4, 4 трубки/час на установку")
    if "pipe" in code or "pump" in code:
        return f"{vol:.0f} {unit} × норма чел·ч/{unit} = {mh:.0f} чел·ч"
    if "demount" in code or "gesnr" in code:
        return f"{vol:.0f} т × норма чел·ч/т = {mh:.0f} чел·ч"
    if "blast" in code:
        return f"{vol:.0f} м² ÷ 100 × 21,94 чел·ч = {mh:.0f} чел·ч (ГЭСН 13-06-007-01)"
    if code:
        return f"{vol:.0f} {unit} ÷ выработка × часы смены = {mh:.0f} чел·ч"
    return "—"


def build_sheet(wb, d):
    tid = d.get("tid")
    t = d.get("smeta") or {}
    p = d.get("params") or {}
    pos = d.get("positions") or []
    crew = d.get("crew") or {}
    rows = d.get("rows") or []
    mtr = d.get("mtr") or []
    visits = d.get("visits") or {}

    ws = wb.create_sheet(f"#{tid}")
    ws.sheet_view.showGridLines = False
    r = 1

    # ── 1. Шапка ───────────────────────────────────────────────────────────
    ws.cell(row=r, column=1, value=f"ТЕНДЕР #{tid} — расчёт трудоёмкости и себестоимости")
    ws.cell(row=r, column=1).font = Font(bold=True, size=14)
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
    r += 1

    cat = CAT_LABEL.get(str(d.get("site_category") or ""), str(d.get("site_category") or "—"))
    mh_total = sum(num(x.get("mh")) for x in pos)
    shift_h = num(p.get("shift_hours"), 12)
    h_net = max(1.0, shift_h - LOSS_MIN / 60) * max(1, num(p.get("shifts_per_day"), 1))

    head = [
        ("Заказчик", str(d.get("customer") or d.get("tender_customer") or "—")),
        ("Работы", str(d.get("title") or d.get("tender_title") or "—")[:150]),
        ("Категория объекта", cat),
        ("Ставка рабочего / мастера / ИТР",
         f"{num(p.get('rate_worker')):,.0f} / {num(p.get('rate_master')):,.0f} / {num(p.get('rate_itr')):,.0f} ₽/смена"),
        ("Срок работ", f"{num(p.get('work_days')):.0f} сут · {num(p.get('shifts_per_day')):.0f} смен/сут · {shift_h:.0f} ч"),
        ("Трудоёмкость (исполнители)", f"{mh_total:,.0f} чел·ч"),
        ("Себестоимость", f"{num(t.get('cost')):,.0f} ₽"),
        ("Цена без НДС / с НДС",
         f"{num(t.get('price_no_vat')):,.0f} / {num(t.get('price_with_vat')):,.0f} ₽"),
    ]
    for k, v in head:
        ws.cell(row=r, column=1, value=k).font = Font(bold=True, size=9)
        ws.cell(row=r, column=1).fill = SEC_FILL
        c = ws.cell(row=r, column=2, value=v)
        c.alignment = Alignment(wrap_text=True, vertical="center")
        ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=8)
        r += 1
    r += 1

    # ── 2. Работы (ДВ) ─────────────────────────────────────────────────────
    r = section(ws, r, "1. ВЕДОМОСТЬ РАБОТ (ДВ): объём → норма → чел·часы", 9)
    header_row(ws, r, ["№", "Работа", "Объём", "Ед.", "Норма (что применено)",
                       "Шифр / основание", "Формула расчёта", "Чел·ч", "Как получены часы"],
               [4, 44, 10, 7, 30, 22, 40, 9, 30])
    r += 1

    sum_mh = 0.0
    for i, x in enumerate(pos, start=1):
        code, label, gesn, basis = norm_info(x)
        mh = num(x.get("mh"))
        sum_mh += mh
        mode = str(x.get("labor_mode") or "")
        note = {
            "norm": "по норме",
            "hours": "часы вписаны вручную",
            "norm_customer": "норма заказчика",
        }.get(mode, mode or "—")
        if x.get("norm_note"):
            note = str(x["norm_note"])[:90]
        vals = [
            i, str(x.get("name") or "")[:120], num(x.get("volume")), str(x.get("unit") or ""),
            label[:90], gesn or "—", formula_text(x, p), mh, note
        ]
        for ci, v in enumerate(vals, start=1):
            c = ws.cell(row=r, column=ci, value=v)
            c.border = BORDER
            c.alignment = Alignment(wrap_text=True, vertical="top")
            if ci in (3, 8):
                c.number_format = "#,##0.#"
        if not code and mh > 0:
            for ci in range(1, 10):
                ws.cell(row=r, column=ci).fill = WARN_FILL
        ws.row_dimensions[r].height = 42
        r += 1

    c = ws.cell(row=r, column=2, value="ИТОГО трудоёмкость (только исполнители)")
    c.font = Font(bold=True)
    c.alignment = Alignment(horizontal="right")
    ws.cell(row=r, column=8, value=round(sum_mh, 1)).font = Font(bold=True, size=11)
    ws.cell(row=r, column=8).number_format = "#,##0.0"
    ws.cell(row=r, column=9, value="мастер и ИТР сюда НЕ входят").font = Font(italic=True, size=9)
    for ci in range(1, 10):
        ws.cell(row=r, column=ci).fill = OK_FILL
        ws.cell(row=r, column=ci).border = BORDER
    r += 2

    # ── 3. Как посчитан срок ───────────────────────────────────────────────
    r = section(ws, r, "2. КАК ПОЛУЧЕН СРОК И ЧТО ЭТО ЗНАЧИТ", 9)
    roles = crew.get("roles") or []
    direct = sum(num(x.get("count")) for x in roles
                 if str(x.get("role_code")) not in ("itr", "master", "safety", "pto"))
    days = num(p.get("work_days"))
    check = direct * days * h_net
    lines = [
        ("Исполнителей в смене", f"{direct:.0f} чел (слесари, сварщики, монтажники)"),
        ("Людей в сутки", f"{direct:.0f} × {num(p.get('shifts_per_day')):.0f} смен = {direct * num(p.get('shifts_per_day')):.0f} чел"),
        ("Человек на установку", "2 чел (1 внутри аппарата, 1 снаружи) — где применимо"),
        ("Производительных часов в сутки",
         f"({shift_h:.0f} ч − {LOSS_MIN} мин потерь) × {num(p.get('shifts_per_day')):.0f} смен = {h_net:.2f} ч"),
        ("Срок работ", f"{days:.2f} сут"),
        ("Проверка: бригада за срок", f"{direct:.0f} чел × {num(p.get('shifts_per_day')):.0f} см × {days:.2f} сут × {h_net / max(1, num(p.get('shifts_per_day'))):.2f} ч = {check:,.0f} чел·ч"),
        ("Часы по нормам", f"{sum_mh:,.0f} чел·ч"),
        ("Расхождение", f"{(check - sum_mh):+,.0f} чел·ч ({((check - sum_mh) / sum_mh * 100 if sum_mh else 0):+.1f} %)"),
    ]
    for k, v in lines:
        ws.cell(row=r, column=1, value=k).font = Font(bold=True, size=9)
        c = ws.cell(row=r, column=2, value=v)
        ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=8)
        c.alignment = Alignment(wrap_text=True)
        r += 1
    r += 1

    # ── 4. Бригада ─────────────────────────────────────────────────────────
    r = section(ws, r, "3. БРИГАДА: кто едет, на сколько смен, сколько стоит", 9)
    header_row(ws, r, ["Роль", "Код", "Чел.", "Смен/сут", "Чел·смен", "Ставка ₽/смена",
                       "Сумма ₽", "В трудоёмкость?", "Примечание"],
               [4, 44, 10, 7, 30, 22, 40, 9, 30])
    # ширины переопределены секцией выше — зададим заново для этого блока
    for ci, w in enumerate([30, 14, 8, 10, 12, 16, 16, 18, 34], start=1):
        ws.column_dimensions[get_column_letter(ci)].width = w
    r += 1

    a_rows = [x for x in rows if str(x.get("section")) == "A" and x.get("kind") == "line"]
    for x in a_rows:
        code = str(x.get("code") or "")
        in_mh = "да" if code == "A3" else ("нет" if code in ("A1", "A2", "A4", "A5", "A6", "A7") else "—")
        note = "исполнитель" if code == "A3" else (
            "ИТР — 1 смена/сут независимо от режима" if code == "A1" else
            "мастер — по сменам объекта" if code == "A2" else "")
        vals = [str(x.get("name") or ""), code, None, None, num(x.get("qty")),
                num(x.get("price")), num(x.get("sum")), in_mh, note]
        for ci, v in enumerate(vals, start=1):
            c = ws.cell(row=r, column=ci, value=v)
            c.border = BORDER
            c.alignment = Alignment(wrap_text=True, vertical="top")
            if ci in (5, 6, 7):
                c.number_format = "#,##0.00"
        r += 1

    for role in roles:
        nm = str(role.get("role") or "")
        code = str(role.get("role_code") or "")
        cnt = num(role.get("count"))
        spd = role.get("shifts_per_day")
        vals = [nm, code, cnt, num(spd) if spd else num(p.get("shifts_per_day")),
                cnt * days * (num(spd) if spd else num(p.get("shifts_per_day"))),
                None, None, "да" if code not in ("itr", "master", "safety", "pto") else "нет",
                "из карточки анализа"]
        for ci, v in enumerate(vals, start=1):
            c = ws.cell(row=r, column=ci, value=v)
            c.border = BORDER
            c.alignment = Alignment(wrap_text=True, vertical="top")
            if ci in (5,):
                c.number_format = "#,##0.0"
        r += 1
    r += 1

    # ── 5. Заезды ──────────────────────────────────────────────────────────
    r = section(ws, r, "4. ЗАЕЗДЫ И КОМАНДИРОВОЧНЫЕ", 9)
    trips = visits.get("trips") if isinstance(visits, dict) else None
    if isinstance(trips, list) and trips:
        header_row(ws, r, ["Заезд", "Откуда", "Куда", "Дней", "", "", "", "", ""],
                   [30, 14, 8, 10, 12, 16, 16, 18, 34])
        r += 1
        for i, tr in enumerate(trips, start=1):
            for ci, v in enumerate([i, tr.get("from"), tr.get("to"), num(tr.get("days"))], start=1):
                c = ws.cell(row=r, column=ci, value=v)
                c.border = BORDER
            r += 1
    else:
        ws.cell(row=r, column=1, value="Разрез по заездам не заполнен — один выезд").font = Font(italic=True)
        r += 1
    for k, v in [
        ("Выездов бригады", f"{num(p.get('trip_count'), 1):.0f}"),
        ("Дорога (в одну сторону)", f"{num(p.get('road_days')):.0f} сут → ×2 на выезд"),
        ("Мобилизация / демобилизация", f"{num(p.get('mob_days')):.0f} сут на выезд"),
        ("Пайковые", f"{num(p.get('meals')):,.0f} ₽/чел·дн"),
        ("Проживание", f"{num(p.get('lodging')):,.0f} ₽/чел·ночь"),
    ]:
        ws.cell(row=r, column=1, value=k).font = Font(bold=True, size=9)
        ws.cell(row=r, column=2, value=v)
        r += 1
    r += 1

    # ── 6. МТР ─────────────────────────────────────────────────────────────
    r = section(ws, r, "5. МАТЕРИАЛЫ И ОБОРУДОВАНИЕ (МТР)", 9)
    header_row(ws, r, ["Наименование", "Кол-во", "Ед.", "Источник", "Цена ₽", "Сумма ₽",
                       "Что это", "Откуда цена", ""],
               [30, 14, 8, 10, 12, 16, 16, 18, 34])
    r += 1
    for m in mtr:
        src = str(m.get("source") or "")
        src_ru = {"warehouse": "наше (склад)", "purchase": "закупка", "rent": "аренда",
                  "customer": "заказчика"}.get(src, src)
        price = num(m.get("price"))
        kind = str(m.get("kind") or m.get("resource_kind") or "")
        if price == 0 and src == "warehouse":
            what = "амортизация в B4"
        elif price == 0 and src == "customer":
            what = "материал заказчика"
        else:
            what = "закупка в G" if src == "purchase" else ("аренда в H" if src == "rent" else "—")
        vals = [str(m.get("name") or "")[:110], num(m.get("qty")), str(m.get("unit") or ""),
                src_ru, price if price else "—", (price * num(m.get("qty"))) if price else "—",
                what, str(m.get("price_note") or "—")[:110], ""]
        for ci, v in enumerate(vals, start=1):
            c = ws.cell(row=r, column=ci, value=v)
            c.border = BORDER
            c.alignment = Alignment(wrap_text=True, vertical="top")
            if ci in (5, 6):
                c.number_format = "#,##0.00"
        if price == 0 and src not in ("warehouse", "customer"):
            for ci in range(1, 10):
                ws.cell(row=r, column=ci).fill = WARN_FILL
        r += 1
    r += 1

    # ── 7. Итоги ───────────────────────────────────────────────────────────
    r = section(ws, r, "6. ИТОГИ СМЕТЫ", 9)
    header_row(ws, r, ["Раздел", "Код", "Сумма ₽", "", "", "", "", "", ""],
               [30, 14, 8, 10, 12, 16, 16, 18, 34])
    r += 1
    for x in rows:
        code = str(x.get("code") or "")
        nm = str(x.get("name") or "")
        if x.get("kind") == "subtotal" or (x.get("kind") == "rollup" and num(x.get("sum")) > 0):
            vals = [nm[:80], code, num(x.get("sum"))]
            for ci, v in enumerate(vals, start=1):
                c = ws.cell(row=r, column=ci, value=v)
                c.border = BORDER
                if ci == 3:
                    c.number_format = "#,##0.00"
                if code in ("R4", "R5", "R7", "R10"):
                    c.font = Font(bold=True)
                    c.fill = OK_FILL
            r += 1

    ws.freeze_panes = "A3"
    return ws


def build_summary(wb, data):
    ws = wb.create_sheet("Сводка", 0)
    ws.sheet_view.showGridLines = False
    ws.cell(row=1, column=1, value="ВОСЕМЬ ТЕНДЕРОВ — сводка после аудита норм (22.11.2026)")
    ws.cell(row=1, column=1).font = Font(bold=True, size=14)
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=9)

    headers = ["Тендер", "Заказчик", "Позиций", "Часы (исполнители)", "Срок, сут",
               "Исполнителей", "Себестоимость", "Цена без НДС", "Проверка часы=состав"]
    widths = [10, 26, 10, 18, 12, 14, 16, 16, 22]
    header_row(ws, 3, headers, widths)
    r = 4
    for d in data:
        t = d.get("smeta") or {}
        p = d.get("params") or {}
        pos = d.get("positions") or []
        crew = d.get("crew") or {}
        roles = crew.get("roles") or []
        direct = sum(num(x.get("count")) for x in roles
                     if str(x.get("role_code")) not in ("itr", "master", "safety", "pto"))
        mh = sum(num(x.get("mh")) for x in pos)
        days = num(p.get("work_days"))
        shift_h = num(p.get("shift_hours"), 12)
        h_net = max(1.0, shift_h - LOSS_MIN / 60) * max(1, num(p.get("shifts_per_day"), 1))
        need = direct * days * h_net
        dev = (need - mh) / mh * 100 if mh else 0
        verdict = "OK" if abs(dev) <= 5 else f"{dev:+.1f} %"
        vals = [f"#{d.get('tid')}", str(d.get("customer") or d.get("tender_customer") or "—")[:40],
                len(pos), round(mh),
                round(days, 1), direct, fmt_money(t.get("cost")), fmt_money(t.get("price_no_vat")), verdict]
        for ci, v in enumerate(vals, start=1):
            c = ws.cell(row=r, column=ci, value=v)
            c.border = BORDER
            c.alignment = Alignment(wrap_text=True, vertical="center")
            if ci in (7, 8):
                c.number_format = "#,##0"
            if ci == 9:
                c.fill = OK_FILL if verdict == "OK" else WARN_FILL
        r += 1

    r += 1
    ws.cell(row=r, column=1, value="Что означает «чел·ч»").font = Font(bold=True, size=11)
    r += 1
    for txt in [
        "Чел·часы в ведомости считаются ТОЛЬКО по исполнителям: слесарь, сварщик, монтажник, чистильщик, изолировщик.",
        "Мастер, ИТР и наблюдающий в трудоёмкость НЕ входят. Они оплачиваются отдельно в смете, раздел A:",
        "   • ИТР: срок × 1 смена × ставка ИТР (одна смена в сутки, сколько бы ни работал объект);",
        "   • Мастер: срок × смены объекта × ставка мастера;",
        "   • Наблюдающий (при ОЗП): срок × смены объекта × ставка рабочего.",
        "Формула трудоёмкости: объём ÷ выработка = исполнительские смены; смены × часы = чел·ч.",
        "Для норм вида «чел·ч на единицу» проще: чел·ч/ед × объём.",
        "Срок работ = чел·ч ÷ (исполнителей в смене × смены в сутки × производительные часы смены).",
    ]:
        c = ws.cell(row=r, column=1, value=txt)
        ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=9)
        c.alignment = Alignment(wrap_text=True, vertical="top")
        r += 1
    ws.freeze_panes = "A4"
    return ws


def main() -> int:
    if not SRC.exists():
        print("нет снимка данных:", SRC)
        return 1
    data = json.loads(SRC.read_text(encoding="utf-8"))
    wb = Workbook()
    wb.remove(wb.active)
    build_summary(wb, data)
    for d in data:
        build_sheet(wb, d)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    wb.save(OUT)
    print(f"готово: {OUT}")
    print(f"листов: {len(wb.sheetnames)} — Сводка + {len(data)} тендеров")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
