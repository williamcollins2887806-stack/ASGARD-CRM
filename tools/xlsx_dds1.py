# -*- coding: utf-8 -*-
"""Добавляю лист 2: движение денежных средств (ДДС)."""
import sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
M = D("1000000")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\17_График_работ_и_ДДС.xlsx"

PRICE_VAT = D("1630000000"); PRICE_NO = Q2(PRICE_VAT / D("1.22"))
NDS_RATE = D("0.22")

# те же работы
IGOR = "Игорь"; GNB = "Субподряд ГНБ"; ZIM = "Субподряд зимник"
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

MONTHS = [(2026,11), (2026,12)] + [(2027,m) for m in range(1,13)] + [(2028,m) for m in range(1,7)]
def mkey(y,m): return y*12+m
def span(y0,m0,y1,m1):
    return mkey(y1,m1) - mkey(y0,m0) + 1

# ---------------- допущения по деньгам
AVANS_PCT = D("0.30")        # аванс от заказчика
AVANS_MONTH = (2026, 12)     # месяц получения аванса
KLOSING_LAG = 1              # акт закрывается через 1 месяц после работ
PAY_LAG = 2                  # оплата от заказчика через 2 мес после акта
SUB_AVANS = D("0.30")        # аванс субчикам
SUB_PAY_LAG = 1              # расчёт с субчиком через 1 мес после акта

styles = dict(
    H=Font(bold=True, color="FFFFFF", size=9),
    B=Font(bold=True, size=10),
    N=Font(size=9),
    T=Font(bold=True, size=14, color="1F3864"),
    S=Font(size=9, italic=True, color="595959"),
)
thin = Side(style="thin", color="BFBFBF")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LEFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RIGHT = Alignment(horizontal="right", vertical="center")

wb = load_workbook(OUT)
ws = wb.create_sheet("ДДС")
ws.sheet_view.showGridLines = False

ws["A1"] = "ГРАФИК ДВИЖЕНИЯ ДЕНЕЖНЫХ СРЕДСТВ (ДДС)"
ws["A1"].font = styles["T"]
ws.merge_cells("A1:F1")
ws["A2"] = ("Цена с НДС 1 630 млн ₽. Аванс заказчика 30 %. Оплата по актам КС-2 через 2 мес. "
            "Зарплата ежемесячно. Расчёт с субподрядчиками через 1 мес после закрытия их актов.")
ws["A2"].font = styles["S"]
ws.merge_cells("A2:F2")

# ---------- блок 1: доходы (поступления от заказчика)
HDR = 4
ws.cell(row=HDR, column=1, value="1. ПОСТУПЛЕНИЯ ОТ ЗАКАЗЧИКА (с НДС)").font = styles["B"]
ws.cell(row=HDR, column=1).fill = PatternFill("solid", fgColor="E2EFDA")
ws.merge_cells(start_row=HDR, start_column=1, end_row=HDR, end_column=3)

H2 = HDR + 1
heads = ["", "Статья", ""] + [f"{m:02d}.{str(y)[2:]}" for y, m in MONTHS] + ["ИТОГО"]
for i, h in enumerate(heads, 1):
    c = ws.cell(row=H2, column=i, value=h)
    if h:
        c.font = styles["H"]; c.fill = PatternFill("solid", fgColor="1F3864")
        c.alignment = CEN; c.border = BOX
    ws.column_dimensions[get_column_letter(i)].width = 4.0 if i > 3 and i < 4 + len(MONTHS) else (34 if i == 2 else 4)

# аванс
AV = Q2(PRICE_VAT * AVANS_PCT)
row_av = H2 + 1
ws.cell(row=row_av, column=2, value="Аванс (30 % от цены)").font = styles["N"]
for j, (y, m) in enumerate(MONTHS):
    cell = ws.cell(row=row_av, column=4 + j)
    cell.border = BOX
    if (y, m) == AVANS_MONTH:
        cell.value = float(AV / M)
        cell.number_format = "#,##0.0"
        cell.fill = PatternFill("solid", fgColor="FFF2CC")
    cell.alignment = RIGHT
ws.cell(row=row_av, column=4 + len(MONTHS), value=float(AV / M)).font = styles["B"]
ws.cell(row=row_av, column=4 + len(MONTHS)).number_format = "#,##0.0"
ws.cell(row=row_av, column=4 + len(MONTHS)).alignment = RIGHT

# оплата по актам (с НДС), с лагом
row_act = row_av + 1
ws.cell(row=row_act, column=2, value="Оплата по актам КС-2 (с НДС)").font = styles["N"]
pay_by_month = {}
for code, name, (y0,m0), (y1,m1), days, who, amt in W:
    n = span(y0,m0,y1,m1)
    per = amt / D(n) * D("1.22")
    for k in range(n):
        mm = mkey(y0,m0) + k
        yy, mo = divmod(mm - 1, 12)
        mo += 1
        tgt = (yy, mo + PAY_LAG)
        ty, tm = divmod(tgt[0]*12 + tgt[1] - 1, 12)
        key = (ty, tm + 1)
        pay_by_month[key] = pay_by_month.get(key, D("0")) + per
tot_pay = D("0")
for j, (y, m) in enumerate(MONTHS):
    cell = ws.cell(row=row_act, column=4 + j)
    v = pay_by_month.get((y, m), D("0"))
    tot_pay += v
    if v:
        cell.value = float(v / M); cell.number_format = "#,##0.0"
    cell.border = BOX; cell.alignment = RIGHT
ws.cell(row=row_act, column=4 + len(MONTHS), value=float(tot_pay / M)).font = styles["B"]
ws.cell(row=row_act, column=4 + len(MONTHS)).number_format = "#,##0.0"
ws.cell(row=row_act, column=4 + len(MONTHS)).alignment = RIGHT

# возврат аванса (зачёт)
row_ret = row_act + 1
ws.cell(row=row_ret, column=2, value="Зачёт аванса (−)").font = styles["N"]
ws.cell(row=row_ret, column=2).font = Font(size=9, color="B01F1F")
for j, (y, m) in enumerate(MONTHS):
    cell = ws.cell(row=row_ret, column=4 + j)
    cell.border = BOX; cell.alignment = RIGHT
    if (y, m) in pay_by_month and pay_by_month[(y, m)] > 0 and (y, m) <= (2027, 6):
        v = min(pay_by_month[(y, m)], AV / D("6"))
        cell.value = -float(v / M); cell.number_format = "#,##0.0"
        cell.font = Font(size=9, color="B01F1F")
ws.cell(row=row_ret, column=4 + len(MONTHS), value=-float(AV / M)).font = Font(size=9, bold=True, color="B01F1F")
ws.cell(row=row_ret, column=4 + len(MONTHS)).number_format = "#,##0.0"
ws.cell(row=row_ret, column=4 + len(MONTHS)).alignment = RIGHT

# чистое поступление
row_net = row_ret + 1
ws.cell(row=row_net, column=2, value="ЧИСТЫЕ ПОСТУПЛЕНИЯ").font = styles["B"]
net_by = {}
for j, (y, m) in enumerate(MONTHS):
    av = AV if (y, m) == AVANS_MONTH else D("0")
    pa = pay_by_month.get((y, m), D("0"))
    rt = min(pa, AV / D("6")) if (y, m) <= (2027, 6) else D("0")
    net = av + pa - rt
    net_by[(y, m)] = net
    cell = ws.cell(row=row_net, column=4 + j)
    if net:
        cell.value = float(net / M); cell.number_format = "#,##0.0"
    cell.border = BOX; cell.alignment = RIGHT
    cell.fill = PatternFill("solid", fgColor="E2EFDA")
TN = sum(net_by.values(), D("0"))
ws.cell(row=row_net, column=4 + len(MONTHS), value=float(TN / M)).font = styles["B"]
ws.cell(row=row_net, column=4 + len(MONTHS)).number_format = "#,##0.0"
ws.cell(row=row_net, column=4 + len(MONTHS)).alignment = RIGHT
ws.cell(row=row_net, column=4 + len(MONTHS)).fill = PatternFill("solid", fgColor="E2EFDA")

print(f"Поступления: {TN/M:,.1f} млн (аванс {AV/M:,.1f} + оплата {tot_pay/M:,.1f} − зачёт {AV/M:,.1f})")
wb.save(OUT)
print("лист ДДС: блок поступлений готов")
