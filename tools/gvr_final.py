# -*- coding: utf-8 -*-
"""
ГВР финальный: 4 листа, крупный шрифт для экрана 65".
Лист 1: Гант вариант 1 (2 смены, 2 бригады зимник)
Лист 2: Гант вариант 2 (не успевает)
Лист 3: Деньги по дням + кассовый разрыв
Лист 4: Итог: маржа с разницей за кабель и без
"""
import sys
from datetime import date, timedelta
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

M = D("1000000"); NDS = D("1.22")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\19_ГВР_финал_для_директора.xlsx"

# ---------- параметры
CONTRACT = date(2026, 12, 11)
D_AV = CONTRACT + timedelta(days=7)          # 18.12 аванс
D_ST = D_AV + timedelta(days=5)              # 23.12 старт
PRICE = D("1630000000")
ASG = PRICE * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
CAB_M = D("160182"); CAB_800 = CAB_M * D("800"); CAB_430 = CAB_M * D("430") * NDS
TECH = D("195000000")

# ---------- цвета
N0 = "1F3864"; B0 = "2E5395"; RD = "C00000"; GN = "1F6B3A"
F_ZIM = "FFE699"; F_GNB = "BDD7EE"; F_BIC = "E2EFDA"; F_ASG = "D9D2E9"
F_RISK = "FCE4EC"; F_MON = "FFF2CC"
H_FONT = Font(bold=True, color="FFFFFF", size=11)
T_FONT = Font(bold=True, size=18, color=N0)
S_FONT = Font(size=11, italic=True, color="595959")
B_FONT = Font(bold=True, size=11)
N_FONT = Font(size=10)
BIG = Font(bold=True, size=12)
thin = Side(style="thin", color="A6A6A6")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RGT = Alignment(horizontal="right", vertical="center")

wb = Workbook()

# ======================================================== ФУНКЦИЯ ГАНТА
def make_gant(ws, title, subtitle, works, axis_start, axis_end, hdr_color=N0):
    ws.sheet_view.showGridLines = False
    ws["A1"] = title
    ws["A1"].font = T_FONT
    ws.merge_cells("A1:H1")
    ws["A2"] = subtitle
    ws["A2"].font = S_FONT
    ws.merge_cells("A2:H2")

    HDR = 4
    heads = ["№", "Работа", "Исполнитель", "Ресурсы", "Начало", "Конец", "Дней", "млн ₽"]
    for i, h in enumerate(heads, 1):
        c = ws.cell(row=HDR, column=i, value=h)
        c.font = H_FONT; c.fill = PatternFill("solid", fgColor=hdr_color)
        c.alignment = CEN; c.border = BOX
    ws.row_dimensions[HDR].height = 34

    # ось: месяцы крупно + дни мелко
    AX = 9
    ndays = (axis_end - axis_start).days + 1
    # строка месяцев
    mrow = HDR + 1
    cur = None
    start_i = 0
    for i in range(ndays):
        d = axis_start + timedelta(days=i)
        if cur is None:
            cur = (d.year, d.month); start_i = i
        elif (d.year, d.month) != cur:
            c = ws.cell(row=mrow, column=AX + start_i)
            c.value = f"{cur[0]}.{cur[1]:02d}"
            c.font = Font(bold=True, size=10, color="FFFFFF")
            c.fill = PatternFill("solid", fgColor=B0)
            c.alignment = CEN
            ws.merge_cells(start_row=mrow, start_column=AX + start_i,
                           end_row=mrow, end_column=AX + i - 1)
            cur = (d.year, d.month); start_i = i
    c = ws.cell(row=mrow, column=AX + start_i)
    c.value = f"{cur[0]}.{cur[1]:02d}"
    c.font = Font(bold=True, size=10, color="FFFFFF")
    c.fill = PatternFill("solid", fgColor=B0)
    c.alignment = CEN
    ws.merge_cells(start_row=mrow, start_column=AX + start_i,
                   end_row=mrow, end_column=AX + ndays - 1)
    ws.row_dimensions[mrow].height = 20

    # строка дней
    drow = mrow + 1
    for i in range(ndays):
        d = axis_start + timedelta(days=i)
        c = ws.cell(row=drow, column=AX + i, value=d.day)
        c.font = Font(size=8, color="404040")
        c.alignment = CEN
        if d.weekday() >= 5:
            c.fill = PatternFill("solid", fgColor="E7E6E6")
        ws.column_dimensions[get_column_letter(AX + i)].width = 3.0
    ws.row_dimensions[drow].height = 16

    r = drow + 1
    for num, name, who, res, a, b, amt, color in works:
        ws.cell(row=r, column=1, value=num).font = N_FONT
        ws.cell(row=r, column=1).alignment = CEN
        ws.cell(row=r, column=2, value=name).font = Font(size=10)
        ws.cell(row=r, column=2).alignment = LFT
        cw = ws.cell(row=r, column=3, value=who)
        cw.font = Font(size=9); cw.alignment = CEN
        cw.fill = PatternFill("solid", fgColor=color)
        ws.cell(row=r, column=4, value=res).font = Font(size=9)
        ws.cell(row=r, column=4).alignment = LFT
        ws.cell(row=r, column=5, value=a.strftime("%d.%m")).font = N_FONT
        ws.cell(row=r, column=5).alignment = CEN
        ws.cell(row=r, column=6, value=b.strftime("%d.%m")).font = N_FONT
        ws.cell(row=r, column=6).alignment = CEN
        ws.cell(row=r, column=7, value=(b - a).days + 1).font = N_FONT
        ws.cell(row=r, column=7).alignment = CEN
        ca = ws.cell(row=r, column=8, value=float(amt / M))
        ca.number_format = "#,##0.0"; ca.font = Font(size=10, bold=True); ca.alignment = RGT
        i0 = max(0, (a - axis_start).days)
        i1 = min(ndays - 1, (b - axis_start).days)
        for i in range(i0, i1 + 1):
            ws.cell(row=r, column=AX + i).fill = PatternFill("solid", fgColor=color)
        for ci in range(1, 9):
            ws.cell(row=r, column=ci).border = BOX
        r += 1
    return r, AX, ndays

# ======================================================== ВАРИАНТ 1
ws1 = wb.active
ws1.title = "1. Успеваем"

W1 = [
    ("1", "Контракт, БГ на аванс", "Асгард", "2 недели", CONTRACT, CONTRACT + timedelta(days=7),
     D("36000000"), F_ASG),
    ("2", "Аванс на ОБС 30 %", "Заказчик", "489 млн", D_AV, D_AV, D("0"), F_ASG),
    ("3", "Договоры с Бикаром и субчиками", "Асгард/Бикар", "юристы", 
     D_AV + timedelta(days=1), D_AV + timedelta(days=3), D("0"), F_ASG),
    ("4", "Авансы субчикам 30 %", "Бикар", "96 + 96 млн",
     D_AV + timedelta(days=2), D_AV + timedelta(days=4), ZIM * D("0.3") + GNB * D("0.3"), F_BIC),
    ("5", "Заказ кабеля, оплата 50 %", "Бикар", "поставка 7 нед",
     D_AV + timedelta(days=3), D_AV + timedelta(days=3), CAB_800 * D("0.5"), F_BIC),
    ("6", "Лизинг: бульдозеры, экскаваторы, КМУ", "Бикар", "аванс 35 %",
     D_AV + timedelta(days=3), D_AV + timedelta(days=20), D("68000000"), F_BIC),
    ("7", "Покупка мелкой техники", "Бикар", "вагон-дома, генераторы",
     D_AV + timedelta(days=4), D_AV + timedelta(days=22), D("58000000"), F_BIC),
    ("8", "Мобилизация, тралы, люди", "Бикар", "2 трала, 4 автобуса",
     D_AV + timedelta(days=4), D_ST, D("40000000"), F_BIC),
    ("9", "ПЕСОК: тралы завозят на начало зимника", "Бикар", "5 732 мешка, 9 171 т",
     D_AV + timedelta(days=5), D_ST + timedelta(days=30), D("9200000"), F_MON),
    ("10", "Зимник 120 км: бригада 1 (ПК 0–600)", "Субподряд зимник", "К700 2, бульдозер 1",
     D_ST, D_ST + timedelta(days=20), ZIM * D("0.25") / NDS, F_ZIM),
    ("11", "Зимник 120 км: бригада 2 (ПК 600–1200)", "Субподряд зимник", "К700 2, бульдозер 1",
     D_ST, D_ST + timedelta(days=20), ZIM * D("0.25") / NDS, F_ZIM),
    ("12", "Переправы 10 шт (естественный лёд + усиление)", "Субподряд зимник",
     "Трэколы 4, цистерны 4", D_ST + timedelta(days=10), D_ST + timedelta(days=35),
     D("11000000"), F_ZIM),
    ("13", "Переходы через газопровод 7 шт", "Субподряд зимник", "кран 25 т, тягач",
     D_ST + timedelta(days=15), D_ST + timedelta(days=35), D("7000000"), F_ZIM),
    ("14", "СДАЧА ЗИМНИКА — акт 1", "Бикар → Асгард", "КС-2", 
     date(2027, 1, 20), date(2027, 1, 25), D("0"), "C6E0B4"),
    ("15", "Деньги по акту 1 (через 1 мес)", "Заказчик", "218 млн",
     date(2027, 2, 25), date(2027, 2, 28), D("0"), "C6E0B4"),
    ("16", "Траншея: бригада 1 (ПК 0–7165), 2 смены", "Бикар",
     "бульдозер+фреза, К700 2, 40 чел", D_ST, D_ST + timedelta(days=49),
     D("105000000"), F_BIC),
    ("17", "Траншея: бригада 2 (ПК 7165–14330), 2 смены", "Бикар",
     "бульдозер+фреза, К700 2, 40 чел", D_ST + timedelta(days=49), D_ST + timedelta(days=98),
     D("105000000"), F_BIC),
    ("18", "Песок по трассе: 2 КМУ, 2 смены", "Бикар", "4 мешка/100 м, 30 дней",
     D_ST + timedelta(days=10), D_ST + timedelta(days=45), D("18000000"), F_MON),
    ("19", "Поставка кабеля 160 182 м", "Бикар", "склад ВЗиС №2",
     D_AV + timedelta(days=52), D_AV + timedelta(days=55), CAB_800 * D("0.5"), F_BIC),
    ("20", "Укладка кабеля 143,3 км", "Бикар", "2 колонны, 40 чел",
     D_ST + timedelta(days=50), D_ST + timedelta(days=107), D("22000000"), F_BIC),
    ("21", "ГНБ: 16 переходов, 2 трубы Ду110, 32 приямка", "Субподряд ГНБ",
     "установки 100Т и 50Т, 8 чел", D_ST, D_ST + timedelta(days=120),
     GNB / NDS, F_GNB),
    ("22", "Муфты 81 шт, сварка оптоволокна", "Бикар", "4 сварщика, ЛИОК",
     D_ST + timedelta(days=108), D_ST + timedelta(days=165), D("36000000"), F_BIC),
    ("23", "КИП 528 шт, заземление", "Бикар", "бригада 8 чел",
     D_ST + timedelta(days=108), D_ST + timedelta(days=165), D("30000000"), F_BIC),
    ("24", "Рекультивация 86,5 га", "Субподряд зимник", "бульдозеры, посев",
     D_ST + timedelta(days=130), D_ST + timedelta(days=200), D("24000000"), F_ZIM),
    ("25", "ПНР: измерения, опробование 72 ч", "Бикар", "лаборатория",
     D_ST + timedelta(days=166), D_ST + timedelta(days=186), D("23000000"), F_BIC),
    ("26", "Сдача объекта", "Бикар", "ИТР",
     D_ST + timedelta(days=187), D_ST + timedelta(days=240), D("30000000"), "E7E6E6"),
]

sub1 = (f"Старт {D_ST:%d.%m.%Y} · зимник 2 бригады — сдан 20.01 · кабель 7 недель — "
        f"поставка 12.02 · финиш {D_ST + timedelta(days=240):%d.%m.%Y}")
r, AX, nd = make_gant(ws1, "ВАРИАНТ 1: УСПЕВАЕМ ЗА СЕЗОН", sub1, W1,
                      date(2026, 12, 1), date(2027, 10, 31))

# легенда
r += 1
ws1.cell(row=r, column=2, value="ЦВЕТА").font = BIG
r += 1
for lbl, col in [("Субподряд зимник (320 млн с НДС)", F_ZIM),
                 ("Субподряд ГНБ (320 млн с НДС)", F_GNB),
                 ("Бикар — свои работы", F_BIC),
                 ("Асгард — генподряд", F_ASG),
                 ("Песок и материалы", F_MON)]:
    ws1.cell(row=r, column=2, value=lbl).font = N_FONT
    ws1.cell(row=r, column=2).fill = PatternFill("solid", fgColor=col)
    r += 1

ws1.column_dimensions["A"].width = 4
ws1.column_dimensions["B"].width = 40
ws1.column_dimensions["C"].width = 18
ws1.column_dimensions["D"].width = 26
ws1.column_dimensions["E"].width = 8
ws1.column_dimensions["F"].width = 8
ws1.column_dimensions["G"].width = 6
ws1.column_dimensions["H"].width = 11
ws1.freeze_panes = "I6"

print(f"Вариант 1: {len(W1)} работ")

# ======================================================== ВАРИАНТ 2
ws2 = wb.create_sheet("2. Не успеваем")
W2 = [
    ("1", "Контракт, БГ на аванс", "Асгард", "2 недели", CONTRACT, CONTRACT + timedelta(days=7),
     D("36000000"), F_ASG),
    ("2", "Аванс на ОБС 30 %", "Заказчик", "489 млн", D_AV, D_AV, D("0"), F_ASG),
    ("3", "Договоры, авансы субчикам 30 %", "Бикар", "96 + 96 млн",
     D_AV + timedelta(days=2), D_AV + timedelta(days=4), ZIM * D("0.3") + GNB * D("0.3"), F_BIC),
    ("4", "Заказ кабеля, оплата 50 %", "Бикар", "поставка 7 нед",
     D_AV + timedelta(days=3), D_AV + timedelta(days=3), CAB_800 * D("0.5"), F_BIC),
    ("5", "Лизинг и мелкая техника", "Бикар", "аванс 35 %",
     D_AV + timedelta(days=3), D_AV + timedelta(days=22), D("126000000"), F_BIC),
    ("6", "Мобилизация", "Бикар", "2 трала, 4 автобуса",
     D_AV + timedelta(days=4), D_ST, D("40000000"), F_BIC),
    ("7", "ПЕСОК: тралы на начало зимника", "Бикар", "5 732 мешка",
     D_AV + timedelta(days=5), D_ST + timedelta(days=30), D("9200000"), F_MON),
    ("8", "Зимник 120 км — ОДНА бригада, 3 км/сутки", "Субподряд зимник",
     "К700 4, бульдозер 2, 40 чел", D_ST, D_ST + timedelta(days=40),
     ZIM / NDS, F_ZIM),
    ("9", "Переправы 10 шт", "Субподряд зимник", "Трэколы, цистерны",
     D_ST + timedelta(days=10), D_ST + timedelta(days=45), D("11000000"), F_ZIM),
    ("10", "ПРОСРОЧКА: план 31.01, факт 01.02", "—", "риск штрафа",
     D_ST + timedelta(days=40), D_ST + timedelta(days=40), D("0"), F_RISK),
    ("11", "Сдача зимника — акт 1", "Бикар → Асгард", "КС-2",
     date(2027, 2, 5), date(2027, 2, 10), D("0"), "C6E0B4"),
    ("12", "Деньги по акту 1", "Заказчик", "218 млн",
     date(2027, 3, 10), date(2027, 3, 15), D("0"), "C6E0B4"),
    ("13", "Траншея: бригада 1", "Бикар", "2 смены",
     D_ST, D_ST + timedelta(days=49), D("105000000"), F_BIC),
    ("14", "Траншея: бригада 2", "Бикар", "2 смены",
     D_ST + timedelta(days=49), D_ST + timedelta(days=98), D("105000000"), F_BIC),
    ("15", "Песок по трассе: 2 КМУ", "Бикар", "4 мешка/100 м",
     D_ST + timedelta(days=10), D_ST + timedelta(days=60), D("18000000"), F_MON),
    ("16", "Поставка кабеля", "Бикар", "склад",
     date(2027, 2, 12), date(2027, 2, 15), CAB_800 * D("0.5"), F_BIC),
    ("17", "Укладка кабеля — сдвиг", "Бикар", "2 колонны",
     date(2027, 2, 16), date(2027, 4, 30), D("22000000"), F_BIC),
    ("18", "ГНБ 16 переходов", "Субподряд ГНБ", "установки 100Т, 50Т",
     D_ST, D_ST + timedelta(days=130), GNB / NDS, F_GNB),
    ("19", "Муфты, КИП", "Бикар", "сварщики, бригада",
     date(2027, 5, 1), date(2027, 7, 15), D("66000000"), F_BIC),
    ("20", "Рекультивация", "Субподряд зимник", "бульдозеры",
     date(2027, 6, 15), date(2027, 8, 25), D("24000000"), F_ZIM),
    ("21", "ПНР и сдача", "Бикар", "лаборатория",
     date(2027, 7, 20), date(2027, 9, 15), D("53000000"), F_BIC),
    ("22", "ШТРАФ за просрочку сдачи", "Бикар", "риск",
     date(2027, 9, 15), date(2027, 9, 15), D("0"), F_RISK),
]
sub2 = (f"Старт {D_ST:%d.%m.%Y} · зимник ОДНА бригада — сдан 10.02 · просрочка 10 дней · "
        f"кабель 15.02 · финиш 15.09.2027 · штраф за срыв срока")
r2, _, _ = make_gant(ws2, "ВАРИАНТ 2: НЕ УСПЕВАЕМ — РИСК ШТРАФА", sub2, W2,
                     date(2026, 12, 1), date(2027, 10, 31), hdr_color="C00000")
for c, w in [("A", 4), ("B", 40), ("C", 18), ("D", 26), ("E", 8), ("F", 8), ("G", 6), ("H", 11)]:
    ws2.column_dimensions[c].width = w
ws2.freeze_panes = "I6"
print(f"Вариант 2: {len(W2)} работ")

# ======================================================== НАСТРОЙКА ПЕЧАТИ
for s in wb.worksheets:
    s.page_setup.orientation = "landscape"
    s.page_setup.paperSize = 8
    s.page_setup.fitToWidth = 1
    s.page_setup.fitToHeight = 0
    s.sheet_properties.pageSetUpPr.fitToPage = True
    s.page_margins.left = 0.2; s.page_margins.right = 0.2
    s.page_margins.top = 0.3; s.page_margins.bottom = 0.3

wb.save(OUT)
print(f"\nСохранено: {OUT}")
