# -*- coding: utf-8 -*-
"""Excel: лист 1 — график работ (Ганта), лист 2 — ДДС."""
import os, sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
M = D("1000000")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\17_График_работ_и_ДДС.xlsx"

PRICE_VAT = D("1630000000"); PRICE_NO = Q2(PRICE_VAT / D("1.22"))
IGOR = "Игорь"; GNB = "Субподряд ГНБ"; ZIM = "Субподряд зимник"

# код, название, начало год/мес, конец год/мес, дней, исполнитель, сумма без НДС
W = [
    ("1.1", "Мобилизация, перебазировка техники", (2026,11), (2026,12), 45, IGOR, D("38000000")),
    ("1.2", "Подготовка лагеря ВЗиС №2 (ПК 806)", (2026,12), (2027,1), 40, IGOR, D("32000000")),
    ("2.1", "Устройство зимней автодороги 120 км", (2026,12), (2027,1), 40, ZIM, D("152560640")),
    ("2.2", "Ледовые переправы 14 шт", (2026,12), (2027,1), 35, ZIM, D("13500000")),
    ("2.3", "Переходы через газопровод 7 шт / 3 места", (2026,12), (2027,1), 21, ZIM, D("8000000")),
    ("2.4", "Развозка песка и плит КОТ (80 дней)", (2027,1), (2027,4), 80, ZIM, D("45000000")),
    ("2.5", "Содержание зимника, сезон 1 (5 мес)", (2027,1), (2027,5), 150, ZIM, D("112453705")),
    ("2.6", "Монтаж КОТ 62 шт + траншеи на водных преградах", (2027,1), (2027,3), 60, ZIM, D("62000000")),
    ("2.7", "Рекультивация 86,5 га", (2027,6), (2027,9), 100, ZIM, D("24000000")),
    ("2.8", "Содержание зимника, сезон 2 (6 мес)", (2027,12), (2028,5), 180, ZIM, D("112453705")),
    ("3.1", "ГНБ: 16 переходов, 4 778 м", (2027,2), (2027,5), 120, GNB, D("275409836")),
    ("3.2", "Труба ПЭ, затяжка, КОТ на переходах", (2027,3), (2027,5), 80, GNB, D("68852459")),
    ("4.1", "Траншея: колонна №1 (ПК 0 – ПК 806)", (2027,2), (2027,3), 58, IGOR, D("66300000")),
    ("4.2", "Траншея: колонна №2 (ПК 806 – ПК 1433)", (2027,2), (2027,3), 58, IGOR, D("66300000")),
    ("4.3", "Укладка кабеля 160,18 км + сигнальная лента", (2027,2), (2027,4), 75, IGOR, D("106000000")),
    ("4.4", "Обратная засыпка, планировка", (2027,3), (2027,4), 45, IGOR, D("14700000")),
    ("5.1", "Монтаж муфт 81 шт, сварка оптоволокна", (2027,4), (2027,6), 75, IGOR, D("36300000")),
    ("5.2", "Монтаж КИП 528 шт, заземление", (2027,4), (2027,6), 75, IGOR, D("30300000")),
    ("6.1", "Измерения ВОЛС, ПНР 72 ч", (2027,6), (2027,7), 45, IGOR, D("23000000")),
    ("6.2", "Устранение замечаний, сдача", (2027,9), (2027,11), 70, IGOR, D("30000000")),
]

TOT = sum(x[6] for x in W)
RESERVE = PRICE_NO - TOT

# месяцы для оси
MONTHS = []
for y, m in [(2026,11), (2026,12)] + [(2027, m) for m in range(1, 13)] + [(2028, m) for m in range(1, 7)]:
    MONTHS.append((y, m))

def mkey(y, m):
    return y * 12 + m

def active(y0, m0, y1, m1, y, m):
    a, b, c = mkey(y0, m0), mkey(y, m), mkey(y1, m1)
    return a <= c <= b

# ---------------- стили
NAVY = "1F3864"; BLUE = "2E5395"; LIGHT = "D9E2F3"; GREY = "F2F2F2"
YEL = "FFF2CC"; GRN = "E2EFDA"; RED = "FCE4EC"; ORG = "FBE5D6"
H_FONT = Font(bold=True, color="FFFFFF", size=10)
T_FONT = Font(bold=True, size=14, color=NAVY)
S_FONT = Font(size=9, italic=True, color="595959")
B_FONT = Font(bold=True, size=10)
N_FONT = Font(size=10)
thin = Side(style="thin", color="BFBFBF")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LEFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RIGHT = Alignment(horizontal="right", vertical="center")

def money(v, dec=1):
    """в млн с одним знаком"""
    return float(D(v) / M) if dec else float(D(v))

wb = Workbook()

# ==================================================================== ЛИСТ 1
ws = wb.active
ws.title = "График работ"
ws.sheet_view.showGridLines = False

ws["A1"] = "ГРАФИК ПРОИЗВОДСТВА РАБОТ"
ws["A1"].font = T_FONT
ws.merge_cells("A1:E1")
ws["A2"] = ("Магистральный газопровод Бованенково–Ухта. III нитка. ВОЛС. "
            "Этап 8.1.1. Три исполнителя: Игорь, субподряд ГНБ, субподряд зимник")
ws["A2"].font = S_FONT
ws.merge_cells("A2:E2")
ws["A3"] = f"Цена без НДС: {PRICE_NO/1000000:,.1f} млн ₽  |  Сумма этапов: {TOT/1000000:,.1f} млн ₽  |  Резерв: {RESERVE/1000000:,.1f} млн ₽"
ws["A3"].font = S_FONT
ws.merge_cells("A3:E3")

HDR = 5
heads = ["Код", "Работа", "Исполнитель", "Начало", "Конец", "Дней", "Сумма, млн ₽"]
for i, h in enumerate(heads, 1):
    c = ws.cell(row=HDR, column=i, value=h)
    c.font = H_FONT; c.fill = PatternFill("solid", fgColor=NAVY)
    c.alignment = CEN; c.border = BOX

# первая колонка под месяцы — начиная с H
MSTART = len(heads) + 1
MN = {IGOR: GRN, GNB: LIGHT, ZIM: YEL}

for j, (y, m) in enumerate(MONTHS):
    col = MSTART + j
    c = ws.cell(row=HDR, column=col, value=f"{m:02d}.{str(y)[2:]}")
    c.font = Font(bold=True, size=8, color="FFFFFF")
    c.fill = PatternFill("solid", fgColor=BLUE if y == 2027 else "7F7F7F")
    c.alignment = CEN; c.border = BOX
    ws.column_dimensions[get_column_letter(col)].width = 4.2

r = HDR + 1
for code, name, (y0, m0), (y1, m1), days, who, amount in W:
    ws.cell(row=r, column=1, value=code).font = N_FONT
    ws.cell(row=r, column=1).alignment = CEN
    ws.cell(row=r, column=2, value=name).font = N_FONT
    ws.cell(row=r, column=2).alignment = LEFT
    cw = ws.cell(row=r, column=3, value=who)
    cw.font = Font(size=9); cw.alignment = CEN
    cw.fill = PatternFill("solid", fgColor=MN[who])
    ws.cell(row=r, column=4, value=f"{m0:02d}.{y0}").alignment = CEN
    ws.cell(row=r, column=5, value=f"{m1:02d}.{y1}").alignment = CEN
    ws.cell(row=r, column=6, value=days).alignment = CEN
    ca = ws.cell(row=r, column=7, value=float(amount / M))
    ca.number_format = "#,##0.0"; ca.alignment = RIGHT; ca.font = Font(size=10, bold=True)
    for j, (y, m) in enumerate(MONTHS):
        cell = ws.cell(row=r, column=MSTART + j)
        cell.border = BOX
        if active(y0, m0, y1, m1, y, m):
            cell.fill = PatternFill("solid", fgColor=MN[who])
    for ci in range(1, 8):
        ws.cell(row=r, column=ci).border = BOX
    r += 1

# итог
rt = r
ws.cell(row=rt, column=2, value="ИТОГО ПО ЭТАПАМ").font = B_FONT
ws.cell(row=rt, column=7, value=float(TOT / M)).font = B_FONT
ws.cell(row=rt, column=7).number_format = "#,##0.0"
ws.cell(row=rt, column=7).alignment = RIGHT
for ci in range(1, 8):
    ws.cell(row=rt, column=ci).fill = PatternFill("solid", fgColor=GREY)
    ws.cell(row=rt, column=ci).border = BOX
r += 1
ws.cell(row=r, column=2, value="РЕЗЕРВ (непредвиденные, резерв генподряда)").font = Font(size=9, italic=True)
ws.cell(row=r, column=7, value=float(RESERVE / M)).font = Font(size=9, italic=True)
ws.cell(row=r, column=7).number_format = "#,##0.0"
ws.cell(row=r, column=7).alignment = RIGHT
r += 1
ws.cell(row=r, column=2, value="ЦЕНА БЕЗ НДС").font = B_FONT
ws.cell(row=r, column=7, value=float(PRICE_NO / M)).font = B_FONT
ws.cell(row=r, column=7).number_format = "#,##0.0"
ws.cell(row=r, column=7).alignment = RIGHT
for ci in range(1, 8):
    ws.cell(row=r, column=ci).fill = PatternFill("solid", fgColor=ORG)
    ws.cell(row=r, column=ci).border = BOX

# легенда
r += 3
ws.cell(row=r, column=2, value="ИСПОЛНИТЕЛИ И БЮДЖЕТ").font = B_FONT
r += 1
for who, lbl in [(IGOR, "Игорь (свои силы: траншея, кабель, городок, ПНР)"),
                 (GNB, "Субподрядчик ГНБ (16 переходов, 4 778 м)"),
                 (ZIM, "Субподрядчик зимник (120 км, переправы, содержание)")]:
    s = sum(x[6] for x in W if x[5] == who)
    ws.cell(row=r, column=2, value=lbl).font = Font(size=9)
    ws.cell(row=r, column=2).fill = PatternFill("solid", fgColor=MN[who])
    ws.cell(row=r, column=7, value=float(s / M)).font = Font(size=9, bold=True)
    ws.cell(row=r, column=7).number_format = "#,##0.0"
    ws.cell(row=r, column=7).alignment = RIGHT
    ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=6)
    r += 1

# ширины
ws.column_dimensions["A"].width = 6
ws.column_dimensions["B"].width = 46
ws.column_dimensions["C"].width = 17
ws.column_dimensions["D"].width = 8
ws.column_dimensions["E"].width = 8
ws.column_dimensions["F"].width = 6
ws.column_dimensions["G"].width = 13
ws.freeze_panes = f"H{HDR+1}"
ws.row_dimensions[HDR].height = 32

print(f"Лист 1 готов: {len(W)} работ, {len(MONTHS)} месяцев")
wb.save(OUT)
print("сохранено:", OUT)
