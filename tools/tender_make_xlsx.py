# -*- coding: utf-8 -*-
"""
Генератор отчёта и сметы по КП №11/402 (Бованенково-Ухта, III нитка, Этап 8.1.1).
Вход: tools/_tender_data.json (из tender_calc_final.py)
Выход: DOCX-отчёт + XLSX-смета рядом с исходными документами.
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP

from docx import Document
from docx.shared import Pt, Cm, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.section import WD_ORIENT
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, PatternFill, Border, Side
from openpyxl.utils import get_column_letter

sys.stdout.reconfigure(encoding="utf-8")
Q = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)

BASE = r"C:\Users\Nikita-ASGARD\Desktop\кабель Саратовцы"
DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_tender_data.json")
with open(DATA, encoding="utf-8") as f:
    d = json.load(f)

def n(v):
    return D(str(v))

def money(v, kop=True):
    v = n(v)
    s = f"{v:,.2f}" if kop else f"{v:,.0f}"
    return s.replace(",", " ").replace(".", ",")

def mln(v):
    return money(n(v) / D("1000000"), kop=False)

# ============================================================ XLSX
def build_xlsx(path):
    wb = Workbook()
    ws = wb.active
    ws.title = "Смета"

    hdr_fill = PatternFill("solid", fgColor="1F3864")
    hdr_font = Font(bold=True, color="FFFFFF", size=10)
    sub_fill = PatternFill("solid", fgColor="D9E2F3")
    tot_fill = PatternFill("solid", fgColor="FFF2CC")
    thin = Side(style="thin", color="999999")
    box = Border(left=thin, right=thin, top=thin, bottom=thin)

    ws["A1"] = "СМЕТА (собственная оценка) — МГ Бованенково–Ухта, III нитка, Этап 8.1.1 ЛКС ВОЛС ПБ ГП1 – ПБ КС-1"
    ws["A1"].font = Font(bold=True, size=12)
    ws["A2"] = "Цены 2027 г., без НДС. Основание объёмов: ПОС 0441.040.П.8.1/1-2.0004 ПОС1 (Изм.2), КП №11/402."
    ws["A2"].font = Font(size=9, italic=True)

    heads = ["№", "Обоснование / код", "Наименование работ и затрат", "Ед.", "Кол-во",
             "Цена, руб.", "Сумма, руб.", "Как получена цена"]
    row = 4
    for c, h in enumerate(heads, 1):
        cell = ws.cell(row=row, column=c, value=h)
        cell.fill = hdr_fill
        cell.font = hdr_font
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = box
    ws.row_dimensions[row].height = 32

    row += 1
    for i, r in enumerate(d["rows"], 1):
        vals = [i, r["code"], r["name"], r["unit"], n(r["qty"]), n(r["price"]), n(r["total"]), r["why"]]
        for c, v in enumerate(vals, 1):
            cell = ws.cell(row=row, column=c, value=v)
            cell.border = box
            cell.alignment = Alignment(vertical="top", wrap_text=(c in (3, 8)))
            if c in (5, 6, 7):
                cell.number_format = "# ##0.00"
                cell.alignment = Alignment(horizontal="right", vertical="top")
            if c == 1:
                cell.alignment = Alignment(horizontal="center", vertical="top")
            if c == 8:
                cell.font = Font(size=8)
        row += 1

    # итоги
    row += 1
    totals = [
        ("СМР — база для зимнего удорожания", n(d["smr_base"])),
        ("Зимнее удорожание 4,5 %", n(d["zim"])),
        ("Непредвиденные расходы 5 %", n(d["nepr"])),
        ("ИТОГО СЕБЕСТОИМОСТЬ, без НДС", n(d["cost"])),
    ]
    for label, val in totals:
        ws.cell(row=row, column=3, value=label).font = Font(bold=True)
        c = ws.cell(row=row, column=7, value=val)
        c.number_format = "# ##0.00"
        c.font = Font(bold=True)
        for cc in range(1, 9):
            ws.cell(row=row, column=cc).fill = tot_fill
            ws.cell(row=row, column=cc).border = box
        row += 1

    widths = [4, 26, 58, 8, 13, 15, 17, 46]
    for i, w in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "A5"

    # --- лист «Их КП»
    ws2 = wb.create_sheet("Их КП и сверка")
    ws2["A1"] = "РАСЧЁТ ДОГОВОРНОЙ СТОИМОСТИ по КП ООО «Бикар-Инвест» №11/402 от 09.11.2026, тыс. руб."
    ws2["A1"].font = Font(bold=True, size=11)
    for c, h in enumerate(["№", "Наименование", "Сумма, тыс. руб.", "Проверка"], 1):
        cell = ws2.cell(row=3, column=c, value=h)
        cell.fill = hdr_fill
        cell.font = hdr_font
        cell.border = box
    r = 4
    for num, name, val in d["kp_rows"]:
        ws2.cell(row=r, column=1, value=num).border = box
        ws2.cell(row=r, column=2, value=name).border = box
        cc = ws2.cell(row=r, column=3, value=n(val))
        cc.number_format = "# ##0.00"
        cc.border = box
        bold = name.upper().startswith(("ИТОГО", "ВСЕГО")) or name.startswith("ИТОГО")
        if bold:
            for c in range(1, 5):
                ws2.cell(row=r, column=c).font = Font(bold=True)
                ws2.cell(row=r, column=c).fill = sub_fill
        r += 1
    r += 1
    ws2.cell(row=r, column=2, value="ПРОВЕРКА АРИФМЕТИКИ").font = Font(bold=True, size=11)
    r += 1
    for c, h in enumerate(["Операция", "Пересчёт", "В КП", "Дельта"], 1):
        cell = ws2.cell(row=r, column=c, value=h)
        cell.fill = hdr_fill
        cell.font = hdr_font
        cell.border = box
    r += 1
    for op, calc, claimed, delta in d["checks"]:
        ws2.cell(row=r, column=1, value=op).border = box
        for c, v in ((2, n(calc)), (3, n(claimed)), (4, n(delta))):
            cc = ws2.cell(row=r, column=c, value=v)
            cc.number_format = "# ##0.00"
            cc.border = box
        r += 1
    for w, col in ((30, "A"), (58, "B"), (20, "C"), (20, "D")):
        ws2.column_dimensions[col].width = w

    # --- лист «Маржа»
    ws3 = wb.create_sheet("Экономика")
    ws3["A1"] = "ЭКОНОМИКА СДЕЛКИ, руб. без НДС"
    ws3["A1"].font = Font(bold=True, size=12)
    lines = [
        ("", ""),
        ("ИХ ЦЕНА", "КП с НДС 22 % — " + money(d["kp_vat"])),
        ("", "КП без НДС — " + money(d["kp_no"])),
        ("", "минус скидка 100 млн — " + money(d["kp_disc"])),
        ("", "на 1 км линии — " + money(n(d["kp_disc"]) / n(d["volumes"]["l_km"]), kop=False)),
        ("", ""),
        ("МОЯ СЕБЕСТОИМОСТЬ", money(d["cost"])),
        ("", "на 1 км линии — " + money(n(d["cost"]) / n(d["volumes"]["l_km"]), kop=False)),
        ("", ""),
        ("ПРИБЫЛЬ, ЕСЛИ РАБОТАЕМ САМИ", money(n(d["kp_no"]) - n(d["cost"]))),
        ("", "маржа от цены — " + money((n(d["kp_no"]) - n(d["cost"])) / n(d["kp_no"]) * 100) + " %"),
        ("", "чистая после налога 25 % — " + money((n(d["kp_no"]) - n(d["cost"])) * D("0.75"))),
        ("", ""),
        ("ПРИБЫЛЬ БИКАРА (они субподрядчик)", money(n(d["kp_no"]) - n(d["kp_disc"]))),
        ("", "их себестоимость = моя оценка " + money(d["cost"])),
        ("", "их валовая прибыль — " + money(n(d["kp_disc"]) - n(d["cost"]))),
        ("", "чистая после налога 25 % — " + money((n(d["kp_disc"]) - n(d["cost"])) * D("0.75"))),
        ("", ""),
        ("НАША ДЕЛЬТА КАК ГЕНПОДРЯДЧИКА", money(n(d["kp_no"]) - n(d["kp_disc"]))),
        ("", "минус комиссия БГ ~" + money(d["com_bg"])),
        ("", "минус страхование " + money(d["ins"])),
        ("", "минус налог на прибыль 25 % — " + money((n(d["kp_no"]) - n(d["kp_disc"]) - n(d["com_bg"]) - n(d["ins"])) * D("0.25"))),
        ("", "ЧИСТЫМИ — " + money((n(d["kp_no"]) - n(d["kp_disc"]) - n(d["com_bg"]) - n(d["ins"])) * D("0.75"))),
    ]
    r = 3
    for label, val in lines:
        if label:
            ws3.cell(row=r, column=1, value=label).font = Font(bold=True, size=10)
        ws3.cell(row=r, column=2, value=val)
        r += 1
    ws3.column_dimensions["A"].width = 40
    ws3.column_dimensions["B"].width = 62

    wb.save(path)
    print("XLSX:", path)

build_xlsx(os.path.join(BASE, "Смета_Бованенково_ВОЛС_2026-11-18.xlsx"))
print("ok")
