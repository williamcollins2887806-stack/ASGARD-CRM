# -*- coding: utf-8 -*-
"""ГВР Excel: 2 варианта, дни, ресурсы, деньги по дням."""
import sys
from datetime import date, timedelta
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
M = D("1000000"); NDS = D("1.22")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\18_ГВР_график_работ_и_денег.xlsx"

# ---- параметры
CONTRACT = date(2026, 12, 11)
AVANS_LAG = 7
START_DELAY = 5
PRICE = D("1630000000")
ASGARD = PRICE * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
CABLE_PRICE = D("800"); CABLE_LEN = D("160182")
CABLE_SUM = Q2(CABLE_LEN * CABLE_PRICE)
KM = D("143.3"); TR_W = D("0.4"); TR_H = D("1.4")
KM_DAY = D("1.45"); ZIM_KM = D("120"); ZIM_SPEED = D("3")

D_AVANS = CONTRACT + timedelta(days=AVANS_LAG)
D_START = D_AVANS + timedelta(days=START_DELAY)
D_CABLE_ORDER = D_AVANS + timedelta(days=3)
D_CABLE_GET = D_CABLE_ORDER + timedelta(days=49)

# ---- цвета
N0 = "1F3864"; B0 = "2E5395"; GR = "E2EFDA"; YE = "FFF2CC"
RD = "FCE4EC"; OR = "FBE5D6"; BL = "D9E2F3"; GY = "F2F2F2"
PU = "E4DFEC"; TL = "DDEBF7"
HF = Font(bold=True, color="FFFFFF", size=8)
TF = Font(bold=True, size=13, color=N0)
SF = Font(size=8, italic=True, color="595959")
BF = Font(bold=True, size=9)
NF = Font(size=8)
thin = Side(style="thin", color="BFBFBF")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RGT = Alignment(horizontal="right", vertical="center")

wb = Workbook()

# ================================================================ ЛИСТ 1
ws = wb.active
ws.title = "Вариант 1 - успевает"
ws.sheet_view.showGridLines = False

ws["A1"] = "ГРАФИК ВЫПОЛНЕНИЯ РАБОТ (ГВР) — ВАРИАНТ 1: УСПЕВАЕМ ЗА СЕЗОН"
ws["A1"].font = Font(bold=True, size=14, color=N0)
ws.merge_cells("A1:H1")
ws["A2"] = ("Бованенково–Ухта III нитка, ВОЛС, этап 8.1.1. Асгард — генподряд, "
            "Бикар (Игорь) — исполнитель, субчики: зимник и ГНБ по 320 млн с НДС")
ws["A2"].font = SF
ws.merge_cells("A2:H2")
ws["A3"] = (f"Контракт {CONTRACT:%d.%m.%Y}  |  аванс {D_AVANS:%d.%m.%Y}  |  "
            f"старт {D_START:%d.%m.%Y}  |  цена {PRICE/M:,.0f} млн с НДС  |  "
            f"Асгард 10 % = {ASGARD/M:,.0f} млн")
ws["A3"].font = SF
ws.merge_cells("A3:H3")

HDR = 5
heads = ["№", "Работа / этап", "Исполнитель", "Ресурсы", "Начало", "Конец", "Дней", "Стоимость, млн ₽"]
for i, h in enumerate(heads, 1):
    c = ws.cell(row=HDR, column=i, value=h)
    c.font = HF; c.fill = PatternFill("solid", fgColor=N0)
    c.alignment = CEN; c.border = BOX

# ось дней — начиная с I
START_AXIS = date(2026, 12, 1)
END_AXIS = date(2027, 9, 30)
NDAYS = (END_AXIS - START_AXIS).days + 1
AX = 9
for i in range(NDAYS):
    d = START_AXIS + timedelta(days=i)
    c = ws.cell(row=HDR, column=AX + i, value=d.day)
    c.font = Font(size=6, color="FFFFFF")
    c.fill = PatternFill("solid", fgColor=B0 if d.month % 2 else "7F7F7F")
    c.alignment = CEN
    ws.column_dimensions[get_column_letter(AX + i)].width = 2.4

# работы варианта 1 (успевает: 2 бригады на зимнике)
W1 = [
    ("1", "Подписание контракта, банковская гарантия", "Асгард", "БГ на аванс",
     CONTRACT, CONTRACT + timedelta(days=3), D("3000000"), "FBE5D6"),
    ("2", "Получение аванса на ОБС", "Асгард", "ОБС Газпромбанк",
     D_AVANS, D_AVANS, D("0"), "E2EFDA"),
    ("3", "Договоры с Бикаром и субчиками, авансы", "Бикар", "Юристы, бухгалтерия",
     D_AVANS + timedelta(days=2), D_AVANS + timedelta(days=5),
     ZIM * D("0.3") + GNB * D("0.3"), "FFF2CC"),
    ("4", "Мобилизация: тралы, доставка людей", "Бикар", "Тралы 2, вахтовые автобусы 4",
     D_AVANS + timedelta(days=5), D_START, D("40000000"), "DDEBF7"),
    ("5", "Заказ кабеля (поставка 7 недель)", "Бикар", "Договор с заводом",
     D_CABLE_ORDER, D_CABLE_ORDER, CABLE_SUM * D("0.5"), "D9E2F3"),
    ("6", "Лизинг: бульдозеры 4, экскаваторы, КМУ", "Бикар", "Аванс 35 % лизинг",
     D_AVANS + timedelta(days=3), D_AVANS + timedelta(days=20),
     D("68000000"), "FBE5D6"),
    ("7", "Покупка мелкой техники по безналу", "Бикар", "Вагон-дома, генераторы, связь",
     D_AVANS + timedelta(days=5), D_AVANS + timedelta(days=25),
     D("58000000"), "FBE5D6"),
    ("8", "Зимник 120 км: бригада 1 (ПК 0–600)", "Субподряд зимник", "К700 2, бульдозер 1, 20 чел",
     D_START, D_START + timedelta(days=20), ZIM * D("0.5") / NDS, "FFF2CC"),
    ("9", "Зимник 120 км: бригада 2 (ПК 600–1200)", "Субподряд зимник", "К700 2, бульдозер 1, 20 чел",
     D_START, D_START + timedelta(days=20), ZIM * D("0.5") / NDS, "FFF2CC"),
    ("10", "Ледовые переправы 14 шт", "Субподряд зимник", "Трэколы 4, автоцистерны 4",
     D_START, D_START + timedelta(days=35), D("11000000"), "FFF2CC"),
    ("11", "Переходы через газопровод 7 шт", "Субподряд зимник", "Кран 25 т, тягач, бульдозер",
     D_START, D_START + timedelta(days=21), D("7000000"), "FFF2CC"),
    ("12", "Закрытие 1-го акта: зимник сдан", "Бикар → Асгард", "КС-2, КС-3",
     date(2027, 1, 20), date(2027, 1, 25), D("0"), "E2EFDA"),
    ("13", "Оплата первого акта от заказчика", "Асгард", "ОБС",
     date(2027, 2, 25), date(2027, 2, 28), D("0"), "E2EFDA"),
    ("14", "Траншея бригада 1 (ПК 0–7165)", "Бикар", "Бульдозер+фреза, К700 2, 40 чел",
     D_START, D_START + timedelta(days=49), KM * 1000 * TR_W * TR_H * D("0.3") * D("1200"), "E4DFEC"),
    ("15", "Траншея бригада 2 (ПК 7165–14330)", "Бикар", "Бульдозер+фреза, К700 2, 40 чел",
     D_START + timedelta(days=49), D_START + timedelta(days=98),
     KM * 1000 * TR_W * TR_H * D("0.3") * D("1200"), "E4DFEC"),
    ("16", "Песок в биг-бэгах: 5 732 мешка", "Бикар", "КМУ 3 шт, тягачи 5",
     D_START, D_START + timedelta(days=80), D("9200000"), "E4DFEC"),
    ("17", "Поставка кабеля 160 182 м", "Бикар", "Склад ВЗиС №2",
     D_CABLE_GET, D_CABLE_GET + timedelta(days=3), CABLE_SUM * D("0.5"), "D9E2F3"),
    ("18", "Укладка кабеля 143,3 км", "Бикар", "2 колонны, 40 чел",
     D_START + timedelta(days=50), D_START + timedelta(days=107),
     CABLE_SUM / NDS * D("0.15"), "DDEBF7"),
    ("19", "ГНБ 16 переходов, 4 778 м", "Субподряд ГНБ", "Установки 100Т и 50Т, 8 чел",
     D_START, D_START + timedelta(days=120), GNB / NDS, "FFF2CC"),
    ("20", "Монтаж муфт 81 шт, сварка", "Бикар", "Сварщики 4, ЛИОК",
     D_START + timedelta(days=108), D_START + timedelta(days=165), D("36000000"), "DDEBF7"),
    ("21", "КИП 528 шт, заземление", "Бикар", "Бригада 8 чел",
     D_START + timedelta(days=108), D_START + timedelta(days=165), D("30000000"), "DDEBF7"),
    ("22", "Рекультивация 86,5 га", "Субподряд зимник", "Бульдозеры, посев",
     D_START + timedelta(days=130), D_START + timedelta(days=200), D("24000000"), "FFF2CC"),
    ("23", "ПНР: измерения, опробование 72 ч", "Бикар", "Рефлектометры, лаборатория",
     D_START + timedelta(days=166), D_START + timedelta(days=186), D("23000000"), "DDEBF7"),
    ("24", "Сдача объекта, устранение замечаний", "Бикар", "ИТР",
     D_START + timedelta(days=187), D_START + timedelta(days=240), D("30000000"), "F2F2F2"),
]

# считаем сумму работ
TOT_W = sum((x[6] for x in W1), D("0"))
TOTAL_PLAN = TOT_W + ASGARD

print("=" * 100)
print("ВАРИАНТ 1")
print("=" * 100)
print(f"Сумма работ: {TOT_W/M:,.1f} млн")
print(f"Асгард 10 %: {ASGARD/M:,.1f} млн")
print(f"Всего: {TOTAL_PLAN/M:,.1f} млн (цена {PRICE/M:,.1f})")
print(f"Остаток: {(PRICE-TOTAL_PLAN)/M:+,.1f} млн")

r = HDR + 1
for num, name, who, res, a, b, amt, color in W1:
    ws.cell(row=r, column=1, value=num).font = NF
    ws.cell(row=r, column=1).alignment = CEN
    ws.cell(row=r, column=2, value=name).font = NF
    ws.cell(row=r, column=2).alignment = LFT
    ws.cell(row=r, column=3, value=who).font = Font(size=7)
    ws.cell(row=r, column=3).alignment = CEN
    ws.cell(row=r, column=4, value=res).font = Font(size=7)
    ws.cell(row=r, column=4).alignment = LFT
    ws.cell(row=r, column=5, value=a.strftime("%d.%m.%y")).font = NF
    ws.cell(row=r, column=5).alignment = CEN
    ws.cell(row=r, column=6, value=b.strftime("%d.%m.%y")).font = NF
    ws.cell(row=r, column=6).alignment = CEN
    ws.cell(row=r, column=7, value=(b - a).days).font = NF
    ws.cell(row=r, column=7).alignment = CEN
    ca = ws.cell(row=r, column=8, value=float(amt / M))
    ca.number_format = "#,##0.0"; ca.font = Font(size=8, bold=True); ca.alignment = RGT
    # полоса на оси
    i0 = (a - START_AXIS).days
    i1 = (b - START_AXIS).days
    for i in range(max(0, i0), min(NDAYS, i1 + 1)):
        cell = ws.cell(row=r, column=AX + i)
        cell.fill = PatternFill("solid", fgColor=color)
    for ci in range(1, 9):
        ws.cell(row=r, column=ci).border = BOX
    r += 1

# итоги
ws.cell(row=r, column=2, value="ИТОГО РАБОТ").font = BF
ws.cell(row=r, column=8, value=float(TOT_W / M)).font = BF
ws.cell(row=r, column=8).number_format = "#,##0.0"
ws.cell(row=r, column=8).alignment = RGT
for ci in range(1, 9):
    ws.cell(row=r, column=ci).fill = PatternFill("solid", fgColor=GY)
    ws.cell(row=r, column=ci).border = BOX
r += 1
ws.cell(row=r, column=2, value="Асгард 10 % от контракта").font = BF
ws.cell(row=r, column=8, value=float(ASGARD / M)).font = BF
ws.cell(row=r, column=8).number_format = "#,##0.0"
ws.cell(row=r, column=8).alignment = RGT
r += 1
ws.cell(row=r, column=2, value="ЦЕНА КОНТРАКТА С НДС").font = BF
ws.cell(row=r, column=8, value=float(PRICE / M)).font = BF
ws.cell(row=r, column=8).number_format = "#,##0.0"
ws.cell(row=r, column=8).alignment = RGT
for ci in range(1, 9):
    ws.cell(row=r, column=ci).fill = PatternFill("solid", fgColor=OR)
    ws.cell(row=r, column=ci).border = BOX

# ширины
ws.column_dimensions["A"].width = 4
ws.column_dimensions["B"].width = 38
ws.column_dimensions["C"].width = 15
ws.column_dimensions["D"].width = 24
ws.column_dimensions["E"].width = 9
ws.column_dimensions["F"].width = 9
ws.column_dimensions["G"].width = 5
ws.column_dimensions["H"].width = 11
ws.freeze_panes = f"I{HDR+1}"
ws.row_dimensions[HDR].height = 30

wb.save(OUT)
print(f"\nЛист 1 сохранён: {OUT}")
print(f"строк работ: {len(W1)}")
