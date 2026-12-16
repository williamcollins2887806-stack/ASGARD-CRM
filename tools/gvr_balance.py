# -*- coding: utf-8 -*-
"""Лист «Итог»: честный баланс и реальные деньги по дням."""
import sys
from datetime import date, timedelta
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

M = D("1000000"); NDS = D("1.22")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\18_ГВР_график_работ_и_денег.xlsx"

PRICE = D("1630000000"); ASGARD = PRICE * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
CABLE = D("160182") * D("800")
TECH = D("195000000")

N0="1F3864"; RD="B01F1F"; GN="1F6B3A"
HF = Font(bold=True, color="FFFFFF", size=9)
BF = Font(bold=True, size=10)
NF = Font(size=9)
thin = Side(style="thin", color="BFBFBF")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RGT = Alignment(horizontal="right", vertical="center")

wb = load_workbook(OUT)

# удаляем старый лист денег, заменим на честный
if "Деньги по дням" in wb.sheetnames:
    del wb["Деньги по дням"]

ws = wb.create_sheet("Итог и деньги")
ws.sheet_view.showGridLines = False
ws["A1"] = "ИТОГ: БАЛАНС ПРОЕКТА И ДЕНЬГИ ПО ДНЯМ"
ws["A1"].font = Font(bold=True, size=14, color=N0)
ws.merge_cells("A1:E1")
ws["A2"] = ("Исходные: контракт 1 630 млн с НДС, субчики по 320 млн с НДС, "
            "кабель 800 ₽/м с НДС, Асгард 10 %. Все цифры в млн ₽.")
ws["A2"].font = Font(size=9, italic=True, color="595959")
ws.merge_cells("A2:E2")

ws.column_dimensions["A"].width = 44
ws.column_dimensions["B"].width = 14
ws.column_dimensions["C"].width = 14
ws.column_dimensions["D"].width = 14
ws.column_dimensions["E"].width = 58

r = 4
def head(row, cells, color=N0):
    for i, h in enumerate(cells, 1):
        c = ws.cell(row=row, column=i, value=h)
        c.font = HF; c.fill = PatternFill("solid", fgColor=color)
        c.alignment = CEN; c.border = BOX

def line(row, cells, bold=False, fill=None, font=None, num=()):
    for i, v in enumerate(cells, 1):
        c = ws.cell(row=row, column=i)
        if isinstance(v, (int, float)):
            c.value = v; c.number_format = "#,##0.0"; c.alignment = RGT
        else:
            c.value = v; c.alignment = LFT if i in (1, 5) else CEN
        c.font = font or (BF if bold else NF)
        c.border = BOX
        if fill: c.fill = PatternFill("solid", fgColor=fill)

# ---------- 1. БАЛАНС
ws.cell(row=r, column=1, value="1. БАЛАНС ПРОЕКТА").font = Font(bold=True, size=11, color=N0)
r += 1
head(r, ["Статья", "Сумма", "", "", "Комментарий"])
r += 1
INCOME = PRICE
EXP = [
    ("Асгард 10 % от контракта", ASGARD, "доля генподрядчика, забирается из аванса"),
    ("Субподряд зимник", ZIM, "320 млн с НДС, фикс"),
    ("Субподряд ГНБ", GNB, "320 млн с НДС, фикс"),
    ("Кабель 160 182 м × 800 ₽", CABLE, "128,1 млн с НДС, поставка 7 недель"),
    ("ФОТ (131 чел × 12 мес)", D("173362000"), "из калькуляции Игоря"),
    ("Содержание техники, ГСМ", D("132725000"), "аренда/лизинг + топливо"),
    ("Закупка техники", TECH, "лизинг 35 % аванс + наличные"),
    ("МТР прочие", D("200000000"), "песок, муфты, КИП, лента, прочее"),
    ("Расходники", D("20000000"), ""),
    ("Генподряд 1 + 2", D("150000000"), "из калькуляции Игоря"),
    ("Рекультивация", D("10000000"), "занижена, по смете 112 млн"),
    ("БГ на аванс (2,5 %)", D("12000000"), "свыше 30 млн, платит Бикар"),
    ("БГ исполнения (1,5 %)", D("24500000"), "платит Игорь из прибыли"),
]
tot_exp = D("0")
line(r, ["ПРИХОД", float(INCOME/M), None, None, "цена контракта, все акты с НДС"],
     bold=True, fill="E2EFDA")
r += 1
for nm, v, note in EXP:
    tot_exp += v
    line(r, [nm, float(v/M), None, None, note])
    r += 1
line(r, ["ИТОГО РАСХОД", float(tot_exp/M), None, None, ""], bold=True, fill="F8CBAD")
r += 1
saldo = INCOME - tot_exp
line(r, ["САЛЬДО (прибыль)", float(saldo/M), None, None,
         "ОТРИЦАТЕЛЬНОЕ — проект убыточен при этих цифрах"],
     bold=True, fill="FCE4EC", font=Font(bold=True, size=10, color=RD))
r += 1
cash_exp = tot_exp - TECH
resid = TECH * D("0.20")
line(r, ["Денежный расход без техники", float(cash_exp/M), None, None, ""], bold=True)
r += 1
line(r, ["Сальдо по деньгам", float((INCOME-cash_exp)/M), None, None, ""],
     bold=True, font=Font(bold=True, size=9, color=RD))
r += 1
line(r, ["Остаточная техника (износ 20 %)", float(resid/M), None, None, "актив, не деньги"], bold=True)
r += 1
line(r, ["ИТОГО С АКТИВОМ", float((INCOME-cash_exp+resid)/M), None, None, ""],
     bold=True, fill="FFF2CC")

r += 2
# ---------- 2. ДЕНЬГИ ПО ДНЯМ
ws.cell(row=r, column=1, value="2. ДЕНЬГИ ПО ДНЯМ (вариант 1)").font = Font(bold=True, size=11, color=N0)
r += 1
head(r, ["Событие", "Приход", "Расход", "Остаток", "Комментарий / дата"])
r += 1

AVANS = PRICE * D("0.30")
EV = [
    ("18.12 Аванс 30 % на ОБС", AVANS, D("0"), "заказчик переводит на ОБС"),
    ("18.12 БГ на аванс (2,5 %)", D("0"), D("12000000"), "свыше 30 млн, платит Бикар"),
    ("18.12 БГ исполнения (1,5 %)", D("0"), D("24500000"), "платит Игорь из прибыли"),
    ("19.12 Асгард 10 %", D("0"), ASGARD, "забирается из аванса сразу"),
    ("20.12 Аванс зимнику 30 %", D("0"), ZIM*D("0.3"), "96 млн — без него не начнут"),
    ("20.12 Аванс ГНБ 30 %", D("0"), GNB*D("0.3"), "96 млн — старт в январе"),
    ("21.12 Аванс за кабель 50 %", D("0"), CABLE*D("0.5"), "64,1 млн, поставка 7 недель"),
    ("23.12 Лизинг: аванс 35 %", D("0"), D("68000000"), "бульдозеры 4, экскаваторы, КМУ"),
    ("25.12 Мелкая техника по безналу", D("0"), D("58000000"), "вагон-дома, генераторы"),
    ("25.12 Мобилизация", D("0"), D("40000000"), "тралы, доставка 131 чел"),
    ("15.01 ФОТ декабрь", D("0"), D("14000000"), "до 15 числа за декабрь"),
    ("15.02 ФОТ январь", D("0"), D("14000000"), ""),
    ("25.01 Акт 1: зимник сдан", D("0"), D("0"), "КС-2 на 218 млн с НДС"),
    ("25.02 Оплата акта 1", D("218000000"), D("0"), "минус зачёт аванса 30 %"),
    ("28.02 Зимник: 2-й платёж 60 %", D("0"), ZIM*D("0.6"), "192 млн"),
    ("28.02 ГНБ: 2-й платёж 50 %", D("0"), GNB*D("0.5"), "160 млн"),
    ("01.03 Кабель: 2-й платёж", D("0"), CABLE*D("0.5"), "64,1 млн по поставке"),
    ("15.03 ФОТ февраль", D("0"), D("14000000"), ""),
    ("15.04 ФОТ март", D("0"), D("14000000"), ""),
    ("15.05 ФОТ апрель", D("0"), D("14000000"), ""),
    ("15.06 ФОТ май", D("0"), D("14000000"), ""),
    ("01.04 Содержание техники (3 мес)", D("0"), D("33000000"), "11 млн/мес"),
    ("01.06 Содержание техники (3 мес)", D("0"), D("33000000"), ""),
    ("25.05 Акт 2", D("250000000"), D("0"), "траншея + кабель"),
    ("01.06 МТР: песок, муфты, КИП", D("0"), D("220000000"), "по калькуляции Игоря"),
    ("25.07 Акт 3", D("240000000"), D("0"), "муфты, КИП"),
    ("25.08 Акт 4", D("230000000"), D("0"), "ПНР, рекультивация"),
    ("25.09 Акт 5 финал", D("180000000"), D("0"), "сдача объекта"),
    ("30.09 ГНБ: финал 20 %", D("0"), GNB*D("0.2"), "64 млн"),
    ("30.09 Зимник: финал 10 %", D("0"), ZIM*D("0.1"), "32 млн"),
    ("30.09 Генподряд 1 + 2", D("0"), D("150000000"), "из калькуляции Игоря"),
    ("30.09 Рекультивация", D("0"), D("10000000"), ""),
]
bal = D("0"); mn = D("0")
for ev, inc, exp, note in EV:
    bal += inc - exp
    if bal < mn: mn = bal
    line(r, [ev, float(inc/M) if inc else None, float(exp/M) if exp else None,
             float(bal/M), note],
         fill="FCE4EC" if bal < 0 else None,
         font=Font(size=9, color=RD) if bal < 0 else None)
    r += 1

r += 1
line(r, ["МИНИМАЛЬНЫЙ ОСТАТОК В КАССЕ", None, None, float(mn/M),
         "кассовый разрыв — нужны заёмные или отсрочка"], bold=True, fill="FCE4EC",
     font=Font(bold=True, size=10, color=RD))
r += 1
line(r, ["ФИНАЛЬНЫЙ ОСТАТОК", None, None, float(bal/M), ""], bold=True, fill="FFF2CC",
     font=Font(bold=True, size=10))

r += 2
# ---------- 3. РИСКИ
ws.cell(row=r, column=1, value="3. ЧТО ЭТО ЗНАЧИТ").font = Font(bold=True, size=11, color=N0)
r += 1
notes = [
    "При 320+320 субчикам, кабеле 800 ₽/м и Асгарде 10 % проект в МИНУСЕ на 218,7 млн.",
    "Даже если техника — актив, по деньгам минус 23,7 млн.",
    "Причина: 320+320 = 640 млн субподряда, кабель 128, ФОТ 173, техника 195, МТР 200, генподряд 150.",
    "В калькуляции Игоря заложено 1521 млн расходов — это больше цены 1336 млн без НДС.",
    "Вывод: 420+470 (890 млн) субподряда — неподъёмно. Но и 320+320 не оставляет прибыли.",
    "Нужно: либо сбить субподряд до 200+200, либо кабель дешевле, либо отказаться от покупки техники.",
    "Второй риск: зимник одной бригадой не успевает к 31.01 — первый акт уходит в февраль, деньги в март.",
]
for note in notes:
    ws.cell(row=r, column=1, value="•  " + note).font = Font(size=9)
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=5)
    ws.cell(row=r, column=1).alignment = LFT
    r += 1

ws.page_setup.orientation = "landscape"
ws.page_setup.paperSize = 8
ws.page_setup.fitToWidth = 1
ws.page_setup.fitToHeight = 0
ws.sheet_properties.pageSetUpPr.fitToPage = True
ws.page_margins.left = 0.3; ws.page_margins.right = 0.3

wb.save(OUT)
print("=" * 90)
print("ГОТОВО")
print("=" * 90)
print(f"Листы: {wb.sheetnames}")
print(f"\nПриход:            {INCOME/M:>10,.1f}")
print(f"Расход:            {tot_exp/M:>10,.1f}")
print(f"САЛЬДО:            {saldo/M:>+10,.1f}  ← убыток")
print(f"Без техники:       {(INCOME-cash_exp)/M:>+10,.1f}")
print(f"С активом:         {(INCOME-cash_exp+resid)/M:>+10,.1f}")
print(f"Минимум в кассе:   {mn/M:>+10,.1f}")
