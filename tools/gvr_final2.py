# -*- coding: utf-8 -*-
"""Листы 3-4: деньги по дням и итог с двумя вариантами кабеля."""
import sys
from datetime import date, timedelta
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

M = D("1000000"); NDS = D("1.22")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\19_ГВР_финал_для_директора.xlsx"

CONTRACT = date(2026, 12, 11)
D_AV = CONTRACT + timedelta(days=7)
D_ST = D_AV + timedelta(days=5)
PRICE = D("1630000000"); ASG = PRICE * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
CAB_M = D("160182"); CAB_800 = CAB_M * D("800"); CAB_430 = CAB_M * D("430") * NDS
CAB_DIFF = CAB_800 - CAB_430
TECH = D("195000000")
AVANS = PRICE * D("0.30")

N0 = "1F3864"; RD = "C00000"; GN = "1F6B3A"
T2 = Font(bold=True, size=16, color=N0)
S2 = Font(size=10, italic=True, color="595959")
HF2 = Font(bold=True, color="FFFFFF", size=11)
B2 = Font(bold=True, size=11)
N2 = Font(size=10)
BIG2 = Font(bold=True, size=13)
thin = Side(style="thin", color="A6A6A6")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RGT = Alignment(horizontal="right", vertical="center")

wb = load_workbook(OUT)

# ============================================ ЛИСТ 3: ДЕНЬГИ
ws = wb.create_sheet("3. Деньги")
ws.sheet_view.showGridLines = False
ws["A1"] = "ДВИЖЕНИЕ ДЕНЕГ: ЧТО ПРИХОДИТ, ЧТО ПЛАТИМ И ГДЕ ДЫРА"
ws["A1"].font = T2
ws.merge_cells("A1:F1")
ws["A2"] = (f"Аванс {AVANS/M:,.0f} млн 18.12 → Асгард забирает {ASG/M:,.0f} → "
            f"Бикар платит БГ, авансы субчикам, кабель, лизинг. "
            f"Первый акт 25.01, деньги 25.02.")
ws["A2"].font = S2
ws.merge_cells("A2:F2")

hd = ["Дата", "Событие", "Приход", "Расход", "Остаток", "Комментарий"]
for i, h in enumerate(hd, 1):
    c = ws.cell(row=4, column=i, value=h)
    c.font = HF2; c.fill = PatternFill("solid", fgColor=N0)
    c.alignment = CEN; c.border = BOX
ws.row_dimensions[4].height = 28

EV = [
    ("18.12.26", "Аванс 30 % на ОБС", AVANS, D("0"), "заказчик → Асгард"),
    ("18.12.26", "БГ на аванс 2,5 %", D("0"), D("12000000"), "платит Бикар"),
    ("18.12.26", "БГ исполнения 1,5 %", D("0"), D("24500000"), "платит Бикар"),
    ("19.12.26", "Асгард 10 % генподряд", D("0"), ASG, "забирается из аванса"),
    ("20.12.26", "Аванс зимнику 30 %", D("0"), ZIM * D("0.3"), "96 млн"),
    ("20.12.26", "Аванс ГНБ 30 %", D("0"), GNB * D("0.3"), "96 млн"),
    ("21.12.26", "Кабель: оплата 50 %", D("0"), CAB_800 * D("0.5"), "64 млн, поставка 7 нед"),
    ("23.12.26", "Лизинг: аванс 35 %", D("0"), D("68000000"), "бульдозеры, КМУ"),
    ("25.12.26", "Мелкая техника", D("0"), D("58000000"), "вагон-дома, генераторы"),
    ("25.12.26", "Мобилизация", D("0"), D("40000000"), "тралы, люди"),
    ("15.01.27", "ФОТ декабрь", D("0"), D("14000000"), "до 15 числа"),
    ("15.02.27", "ФОТ январь", D("0"), D("14000000"), ""),
    ("25.01.27", "АКТ 1: зимник сдан", D("0"), D("0"), "КС-2 на 218 млн"),
    ("25.02.27", "Оплата акта 1", D("218000000"), D("0"), "минус зачёт аванса"),
    ("28.02.27", "Зимник: 2-й платёж 60 %", D("0"), ZIM * D("0.6"), "192 млн"),
    ("28.02.27", "ГНБ: 2-й платёж 50 %", D("0"), GNB * D("0.5"), "160 млн"),
    ("01.03.27", "Кабель: оплата 50 %", D("0"), CAB_800 * D("0.5"), "64 млн"),
    ("15.03.27", "ФОТ февраль", D("0"), D("14000000"), ""),
    ("15.04.27", "ФОТ март", D("0"), D("14000000"), ""),
    ("15.05.27", "ФОТ апрель", D("0"), D("14000000"), ""),
    ("15.06.27", "ФОТ май", D("0"), D("14000000"), ""),
    ("01.04.27", "Содержание техники 3 мес", D("0"), D("33000000"), "11 млн/мес"),
    ("25.05.27", "АКТ 2: траншея + кабель", D("250000000"), D("0"), ""),
    ("01.06.27", "МТР: песок, муфты, КИП", D("0"), D("220000000"), ""),
    ("01.06.27", "Содержание техники 3 мес", D("0"), D("33000000"), ""),
    ("25.07.27", "АКТ 3: муфты, КИП", D("240000000"), D("0"), ""),
    ("25.08.27", "АКТ 4: ПНР, рекультивация", D("230000000"), D("0"), ""),
    ("25.09.27", "АКТ 5: финал", D("180000000"), D("0"), ""),
    ("30.09.27", "ГНБ: финал 20 %", D("0"), GNB * D("0.2"), "64 млн"),
    ("30.09.27", "Зимник: финал 10 %", D("0"), ZIM * D("0.1"), "32 млн"),
    ("30.09.27", "Рекультивация", D("0"), D("10000000"), ""),
]

r = 5
bal = D("0"); mn = D("0"); mn_d = ""
for dt, ev, inc, exp, note in EV:
    ws.cell(row=r, column=1, value=dt).font = N2
    ws.cell(row=r, column=1).alignment = CEN
    ws.cell(row=r, column=2, value=ev).font = N2
    ws.cell(row=r, column=2).alignment = LFT
    ci = ws.cell(row=r, column=3, value=float(inc/M) if inc else None)
    ci.number_format = "#,##0.0"; ci.alignment = RGT
    ci.font = Font(size=10, color=GN) if inc else N2
    ce = ws.cell(row=r, column=4, value=float(exp/M) if exp else None)
    ce.number_format = "#,##0.0"; ce.alignment = RGT
    ce.font = Font(size=10, color=RD) if exp else N2
    bal += inc - exp
    if bal < mn:
        mn = bal; mn_d = dt
    cb = ws.cell(row=r, column=5, value=float(bal/M))
    cb.number_format = "#,##0.0"; cb.alignment = RGT
    cb.font = Font(size=10, bold=True, color=RD if bal < 0 else GN)
    ws.cell(row=r, column=6, value=note).font = Font(size=9, color="595959")
    ws.cell(row=r, column=6).alignment = LFT
    for k in range(1, 7):
        ws.cell(row=r, column=k).border = BOX
        if bal < 0:
            ws.cell(row=r, column=k).fill = PatternFill("solid", fgColor="FCE4EC")
    r += 1

r += 1
ws.cell(row=r, column=2, value="ХУДШИЙ ОСТАТОК В КАССЕ").font = BIG2
ws.cell(row=r, column=5, value=float(mn/M)).font = Font(bold=True, size=14, color=RD)
ws.cell(row=r, column=5).number_format = "#,##0.0"
ws.cell(row=r, column=5).alignment = RGT
ws.cell(row=r, column=6, value=f"{mn_d} — нужны заёмные или отсрочка").font = Font(size=10, italic=True)
r += 1
ws.cell(row=r, column=2, value="ИТОГ ПРОЕКТА").font = BIG2
ws.cell(row=r, column=5, value=float(bal/M)).font = Font(bold=True, size=14, color=GN if bal > 0 else RD)
ws.cell(row=r, column=5).number_format = "#,##0.0"
ws.cell(row=r, column=5).alignment = RGT
r += 1
for k in range(1, 7):
    ws.cell(row=r-2, column=k).fill = PatternFill("solid", fgColor="FFF2CC")
    ws.cell(row=r-1, column=k).fill = PatternFill("solid", fgColor="E2EFDA")

for c, w in [("A", 11), ("B", 34), ("C", 12), ("D", 12), ("E", 13), ("F", 44)]:
    ws.column_dimensions[c].width = w
ws.freeze_panes = "A5"
print(f"Лист 3: {len(EV)} событий, минимум {mn/M:,.1f} ({mn_d})")

# ============================================ ЛИСТ 4: ИТОГ
ws4 = wb.create_sheet("4. Итог маржи")
ws4.sheet_view.showGridLines = False
ws4["A1"] = "ГЛАВНЫЙ ВОПРОС: СКОЛЬКО ЗАРАБОТАЕМ"
ws4["A1"].font = T2
ws4.merge_cells("A1:E1")
ws4["A2"] = "Два варианта: разницу за кабель вернули заказчику или нет. Всё в млн ₽."
ws4["A2"].font = S2
ws4.merge_cells("A2:E2")

def section(row, title, color):
    c = ws4.cell(row=row, column=1, value=title)
    c.font = Font(bold=True, size=13, color=N0)
    for k in range(1, 6):
        ws4.cell(row=row, column=k).fill = PatternFill("solid", fgColor=color)
    ws4.merge_cells(start_row=row, start_column=1, end_row=row, end_column=5)
    return row + 1

def hr(row, cells):
    for i, h in enumerate(cells, 1):
        c = ws4.cell(row=row, column=i, value=h)
        c.font = HF2; c.fill = PatternFill("solid", fgColor=N0)
        c.alignment = CEN; c.border = BOX
    ws4.row_dimensions[row].height = 26
    return row + 1

def rw(row, cells, bold=False, fill=None, font=None):
    for i, v in enumerate(cells, 1):
        c = ws4.cell(row=row, column=i)
        if isinstance(v, (int, float)):
            c.value = v; c.number_format = "#,##0.0"; c.alignment = RGT
        else:
            c.value = v; c.alignment = LFT if i in (1, 3) else CEN
        c.font = font or (B2 if bold else N2)
        c.border = BOX
        if fill: c.fill = PatternFill("solid", fgColor=fill)
    return row + 1

r = 4
r = section(r, "СТРУКТУРА РАСХОДОВ", "E2EFDA")
r = hr(r, ["Статья", "млн ₽", "Кому / комментарий", "", ""])
posts = [
    ("Цена контракта с НДС", PRICE, "заказчик платит"),
    ("Субподряд зимник", ZIM, "320 с НДС, фикс"),
    ("Субподряд ГНБ", GNB, "320 с НДС, 16 переходов, 2 трубы"),
    ("Асгард 10 % генподряд", ASG, "163 млн — это и есть генподряд"),
    ("ФОТ 131 чел × 12 мес", D("173362000"), "из калькуляции Игоря"),
    ("Содержание техники, ГСМ", D("132725000"), ""),
    ("Закупка техники", TECH, "лизинг 35 % + наличные"),
    ("МТР: кабель + песок + муфты + КИП", D("200000000"),
     "200 млн, кабель 128,1 внутри — не считать дважды"),
    ("БГ на аванс и исполнение", D("36500000"), "12 + 24,5 млн, платит Бикар"),
    ("Рекультивация", D("10000000"), ""),
]
tot = D("0")
for nm, v, note in posts:
    if nm.startswith("Цена"):
        r = rw(r, [nm, float(v/M), note, "", ""], bold=True, fill="E2EFDA")
    else:
        tot += v
        r = rw(r, [nm, float(v/M), note, "", ""])
r = rw(r, ["ИТОГО РАСХОД", float(tot/M), "", "", ""], bold=True, fill="F8CBAD")

r += 1
r = section(r, "ИТОГ: РАЗНИЦА ЗА КАБЕЛЬ ВЕРНУЛИ ИЛИ НЕТ", "FFF2CC")
r = hr(r, ["Показатель", "Не вернули", "Вернули", "Разница", "Что это значит"])

inc_no = PRICE
inc_yes = PRICE + CAB_DIFF
exp = tot          # кабель внутри МТР — двойного счёта нет

# вариант "не вернули": кабель 800 за наш счёт
r = rw(r, ["Выручка", float(inc_no/M), float(inc_yes/M), float(CAB_DIFF/M),
           "заказчик доплачивает разницу"], bold=True)
r = rw(r, ["Расход всего", float(exp/M), float(exp/M), 0.0, "кабель 128 в обоих"])
sal_no = inc_no - exp
sal_yes = inc_yes - exp
r = rw(r, ["МАРЖА", float(sal_no/M), float(sal_yes/M), float(CAB_DIFF/M), ""],
       bold=True, fill="FCE4EC", font=Font(bold=True, size=13, color=RD))
r = rw(r, ["", "", "", "", ""])
r = rw(r, ["Без техники (она актив)", float((inc_no-(exp-TECH))/M),
           float((inc_yes-(exp-TECH))/M), float(CAB_DIFF/M), "деньги в кассе"],
       bold=True)
r = rw(r, ["С остаточной техникой 80 %", float((inc_no-(exp-TECH)+TECH*D('0.8'))/M),
           float((inc_yes-(exp-TECH)+TECH*D('0.8'))/M), float(CAB_DIFF/M), "актив"],
       bold=True, fill="E2EFDA")
r = rw(r, ["Маржа, % от контракта", float(sal_no/PRICE*100), float(sal_yes/PRICE*100),
           float(CAB_DIFF/PRICE*100), "проценты"], bold=True)

r += 1
r = section(r, "ВЫВОД", "FCE4EC")
notes = [
    f"Если разницу за кабель НЕ вернут: маржа {sal_no/M:+,.1f} млн. Проект в минусе.",
    f"Если разницу за кабель ВЕРНУТ: маржа {sal_yes/M:+,.1f} млн. Проект в плюсе.",
    f"Разница {CAB_DIFF/M:,.1f} млн — это ровно та сумма, которую надо вернуть.",
    f"Кабель 800 ₽/м против 430 ₽/м в смете Газпрома. Разница {CAB_DIFF/M:,.1f} млн с НДС.",
    f"Без возврата маржа {sal_no/M:+,.1f} млн — тонко. С возвратом {sal_yes/M:+,.1f} млн — уже нормально.",
    f"Асгард 10 % = {ASG/M:,.0f} млн. Отдельных 150 млн «генподряд» в расчёте нет — двойной счёт убран.",
]
for n in notes:
    ws4.cell(row=r, column=1, value="•  " + n).font = Font(size=11)
    ws4.merge_cells(start_row=r, start_column=1, end_row=r, end_column=5)
    ws4.cell(row=r, column=1).alignment = LFT
    ws4.row_dimensions[r].height = 20
    r += 1

for c, w in [("A", 44), ("B", 16), ("C", 16), ("D", 14), ("E", 46)]:
    ws4.column_dimensions[c].width = w

# печать
for s in wb.worksheets:
    s.page_setup.orientation = "landscape"
    s.page_setup.paperSize = 8
    s.page_setup.fitToWidth = 1
    s.page_setup.fitToHeight = 0
    s.sheet_properties.pageSetUpPr.fitToPage = True
    s.page_margins.left = 0.2; s.page_margins.right = 0.2
    s.page_margins.top = 0.3; s.page_margins.bottom = 0.3

wb.save(OUT)
print("\n" + "=" * 80)
print("ГОТОВО")
print("=" * 80)
print(f"Листы: {wb.sheetnames}")
print(f"\nРасход: {tot/M:,.1f}")
print(f"Маржа без возврата кабеля: {sal_no/M:+,.1f}")
print(f"Маржа с возвратом кабеля:  {sal_yes/M:+,.1f}")
print(f"Разница:                   {CAB_DIFF/M:,.1f}")
