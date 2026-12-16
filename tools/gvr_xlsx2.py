# -*- coding: utf-8 -*-
"""Вариант 2 (не успевает) + лист денег по дням."""
import sys
from datetime import date, timedelta
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

M = D("1000000"); NDS = D("1.22")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\18_ГВР_график_работ_и_денег.xlsx"

CONTRACT = date(2026, 12, 11)
D_AVANS = CONTRACT + timedelta(days=7)
D_START = D_AVANS + timedelta(days=5)
PRICE = D("1630000000"); ASGARD = PRICE * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
CABLE_SUM = D("160182") * D("800")
KM = D("143.3"); TR_W = D("0.4"); TR_H = D("1.4")

N0="1F3864"; B0="2E5395"
HF = Font(bold=True, color="FFFFFF", size=8)
SF = Font(size=8, italic=True, color="595959")
BF = Font(bold=True, size=9)
NF = Font(size=8)
thin = Side(style="thin", color="BFBFBF")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RGT = Alignment(horizontal="right", vertical="center")

wb = load_workbook(OUT)

# ============================================================ ВАРИАНТ 2
ws = wb.create_sheet("Вариант 2 - не успевает")
ws.sheet_view.showGridLines = False
ws["A1"] = "ВАРИАНТ 2: ЗИМНИК ОДНОЙ БРИГАДОЙ — НЕ УСПЕВАЕМ К 31 ЯНВАРЯ"
ws["A1"].font = Font(bold=True, size=14, color="B01F1F")
ws.merge_cells("A1:H1")
ws["A2"] = ("Одна бригада, 3 км/сутки, 40 дней. Старт 23.12 → финиш 01.02. "
            "Первый акт сдвигается на февраль, деньги приходят в марте. "
            "Кабель приходит 08.02, укладка сдвигается, финиш уходит за сезон.")
ws["A2"].font = SF
ws.merge_cells("A2:H2")
ws["A3"] = (f"Контракт {CONTRACT:%d.%m.%Y}  |  старт {D_START:%d.%m.%Y}  |  "
            f"ФИНИШ июль 2027  |  риск штрафа за просрочку")
ws["A3"].font = SF
ws.merge_cells("A3:H3")

HDR = 5
heads = ["№", "Работа / этап", "Исполнитель", "Ресурсы", "Начало", "Конец", "Дней", "Стоимость"]
for i, h in enumerate(heads, 1):
    c = ws.cell(row=HDR, column=i, value=h)
    c.font = HF; c.fill = PatternFill("solid", fgColor="B01F1F")
    c.alignment = CEN; c.border = BOX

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

W2 = [
    ("1", "Подписание контракта, БГ", "Асгард", "БГ на аванс",
     CONTRACT, CONTRACT + timedelta(days=3), D("3000000"), "FBE5D6"),
    ("2", "Получение аванса на ОБС", "Асгард", "ОБС",
     D_AVANS, D_AVANS, D("0"), "E2EFDA"),
    ("3", "Авансы субчикам 30 %", "Бикар", "Переводы",
     D_AVANS + timedelta(days=2), D_AVANS + timedelta(days=5),
     ZIM*D("0.3") + GNB*D("0.3"), "FFF2CC"),
    ("4", "Мобилизация", "Бикар", "Тралы, автобусы",
     D_AVANS + timedelta(days=5), D_START, D("40000000"), "DDEBF7"),
    ("5", "Заказ кабеля", "Бикар", "Завод",
     D_AVANS + timedelta(days=3), D_AVANS + timedelta(days=3), CABLE_SUM*D("0.5"), "D9E2F3"),
    ("6", "Лизинг и покупка техники", "Бикар", "35 % аванс + наличные",
     D_AVANS + timedelta(days=3), D_AVANS + timedelta(days=25), D("126000000"), "FBE5D6"),
    ("7", "Зимник 120 км — ОДНА бригада", "Субподряд зимник", "К700 4, бульдозер 2, 40 чел",
     D_START, D_START + timedelta(days=40), ZIM/NDS, "FFF2CC"),
    ("8", "Переправы 14 шт", "Субподряд зимник", "Трэколы, цистерны",
     D_START, D_START + timedelta(days=35), D("11000000"), "FFF2CC"),
    ("9", "Переходы 7 шт", "Субподряд зимник", "Кран, тягач",
     D_START, D_START + timedelta(days=21), D("7000000"), "FFF2CC"),
    ("10", "Зимник готов, НО срок 31.01 нарушен", "—", "сдвиг на 1 день",
     D_START + timedelta(days=40), D_START + timedelta(days=40), D("0"), "FCE4EC"),
    ("11", "Закрытие 1-го акта", "Бикар → Асгард", "КС-2",
     date(2027, 2, 10), date(2027, 2, 15), D("0"), "E2EFDA"),
    ("12", "Оплата 1-го акта", "Асгард", "ОБС",
     date(2027, 3, 15), date(2027, 3, 20), D("0"), "E2EFDA"),
    ("13", "Траншея бригада 1", "Бикар", "Бульдозер+фреза",
     D_START, D_START + timedelta(days=49), KM*1000*TR_W*TR_H*D("0.3")*D("1200"), "E4DFEC"),
    ("14", "Траншея бригада 2", "Бикар", "Бульдозер+фреза",
     D_START + timedelta(days=49), D_START + timedelta(days=98),
     KM*1000*TR_W*TR_H*D("0.3")*D("1200"), "E4DFEC"),
    ("15", "Песок в биг-бэгах", "Бикар", "КМУ 3, тягачи 5",
     D_START, D_START + timedelta(days=80), D("9200000"), "E4DFEC"),
    ("16", "Поставка кабеля", "Бикар", "Склад",
     date(2027, 2, 8), date(2027, 2, 11), CABLE_SUM*D("0.5"), "D9E2F3"),
    ("17", "Укладка кабеля", "Бикар", "2 колонны",
     date(2027, 2, 11), date(2027, 4, 25), CABLE_SUM/NDS*D("0.15"), "DDEBF7"),
    ("18", "ГНБ 16 переходов", "Субподряд ГНБ", "Установки 100Т, 50Т",
     D_START, D_START + timedelta(days=130), GNB/NDS, "FFF2CC"),
    ("19", "Муфты 81 шт", "Бикар", "Сварщики",
     date(2027, 4, 26), date(2027, 6, 30), D("36000000"), "DDEBF7"),
    ("20", "КИП 528 шт", "Бикар", "Бригада 8",
     date(2027, 4, 26), date(2027, 6, 30), D("30000000"), "DDEBF7"),
    ("21", "Рекультивация", "Субподряд зимник", "Бульдозеры",
     date(2027, 6, 1), date(2027, 8, 10), D("24000000"), "FFF2CC"),
    ("22", "ПНР и сдача", "Бикар", "Лаборатория",
     date(2027, 7, 1), date(2027, 8, 20), D("53000000"), "DDEBF7"),
    ("23", "ШТРАФ за просрочку (если есть)", "Бикар", "риск",
     date(2027, 8, 20), date(2027, 8, 20), D("0"), "FCE4EC"),
]

TOT2 = sum((x[6] for x in W2), D("0"))
r = HDR + 1
for num, name, who, res, a, b, amt, color in W2:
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
    for i in range(max(0, (a - START_AXIS).days), min(NDAYS, (b - START_AXIS).days + 1)):
        ws.cell(row=r, column=AX + i).fill = PatternFill("solid", fgColor=color)
    for ci in range(1, 9):
        ws.cell(row=r, column=ci).border = BOX
    r += 1

for ci in range(1, 9):
    ws.column_dimensions[get_column_letter(ci)].width = [4, 40, 15, 26, 9, 9, 5, 11][ci-1]
ws.freeze_panes = f"I{HDR+1}"
ws.row_dimensions[HDR].height = 30

print(f"Вариант 2: {len(W2)} работ, сумма {TOT2/M:,.1f} млн")

# ============================================================ ДЕНЬГИ ПО ДНЯМ
ws3 = wb.create_sheet("Деньги по дням")
ws3.sheet_view.showGridLines = False
ws3["A1"] = "ДВИЖЕНИЕ ДЕНЕГ ПО ДНЯМ (вариант 1)"
ws3["A1"].font = Font(bold=True, size=13, color=N0)
ws3.merge_cells("A1:F1")
ws3["A2"] = ("Аванс 18.12.2026 на ОБС. Асгард забирает 10 % = 163 млн. "
             "Бикар платит БГ за аванс свыше 30 млн и БГ исполнения. "
             "ФОТ раз в месяц до 15 числа за отработанный месяц.")
ws3["A2"].font = SF
ws3.merge_cells("A2:F2")

h3 = ["Дата", "Событие", "Приход, млн", "Расход, млн", "Остаток, млн", "Комментарий"]
for i, h in enumerate(h3, 1):
    c = ws3.cell(row=4, column=i, value=h)
    c.font = HF; c.fill = PatternFill("solid", fgColor=N0)
    c.alignment = CEN; c.border = BOX

AVANS = D("489000000")
EV = [
    (CONTRACT, "Подписание контракта", D("0"), D("0"), "начало"),
    (D_AVANS, "Аванс 30 % на ОБС", AVANS, D("0"), "от заказчика"),
    (D_AVANS + timedelta(days=1), "Комиссия за БГ на аванс", D("0"), D("12000000"),
     "2,5 % от 489 млн, свыше 30 млн платит Бикар"),
    (D_AVANS + timedelta(days=1), "БГ исполнения контракта", D("0"), D("24500000"),
     "1,5 % от 1 630 млн, платит Игорь из своей прибыли"),
    (D_AVANS + timedelta(days=1), "Асгард 10 % от контракта", D("0"), ASGARD,
     "163 млн — доля генподрядчика"),
    (D_AVANS + timedelta(days=2), "Аванс субчику зимник 30 %", D("0"), ZIM * D("0.3"),
     "96 млн, без него не начнут дорогу"),
    (D_AVANS + timedelta(days=2), "Аванс субчику ГНБ 30 %", D("0"), GNB * D("0.3"),
     "96 млн, старт в январе"),
    (D_AVANS + timedelta(days=3), "Аванс за кабель 50 %", D("0"), CABLE_SUM * D("0.5"),
     "64,1 млн, поставка 7 недель"),
    (D_AVANS + timedelta(days=4), "Лизинг: аванс 35 %", D("0"), D("68000000"),
     "бульдозеры, экскаваторы, КМУ"),
    (D_AVANS + timedelta(days=5), "Закупка мелкой техники", D("0"), D("58000000"),
     "вагон-дома, генераторы, связь"),
    (D_AVANS + timedelta(days=6), "Мобилизация", D("0"), D("40000000"),
     "тралы, доставка людей"),
    (date(2027, 1, 15), "ФОТ за декабрь", D("0"), D("14000000"), "до 15 числа"),
    (date(2027, 1, 20), "Сдача зимника, акт 1", D("0"), D("0"), "КС-2 на 218 млн"),
    (date(2027, 2, 15), "ФОТ за январь", D("0"), D("14000000"), ""),
    (date(2027, 2, 25), "Оплата 1-го акта", D("218000000"), D("0"),
     "с НДС, минус зачёт аванса"),
    (date(2027, 3, 15), "ФОТ за февраль", D("0"), D("14000000"), ""),
    (date(2027, 3, 20), "ГСМ, лагерь, прочее (3 мес)", D("0"), D("45000000"), "текущие"),
    (date(2027, 4, 15), "ФОТ за март", D("0"), D("14000000"), ""),
    (date(2027, 4, 20), "Аванс субчику ГНБ 2-й", D("0"), GNB * D("0.2"), "64 млн"),
    (date(2027, 5, 15), "ФОТ за апрель", D("0"), D("14000000"), ""),
    (date(2027, 5, 25), "Оплата 2-го акта", D("250000000"), D("0"), "траншея + кабель"),
    (date(2027, 6, 15), "ФОТ за май", D("0"), D("14000000"), ""),
    (date(2027, 7, 25), "Оплата 3-го акта", D("240000000"), D("0"), "муфты, КИП"),
    (date(2027, 8, 25), "Оплата 4-го акта", D("230000000"), D("0"), "ПНР, рекультивация"),
    (date(2027, 9, 25), "Финальный акт", D("180000000"), D("0"), "сдача"),
]

r3 = 5
bal = D("0")
for d, ev, inc, exp, note in EV:
    ws3.cell(row=r3, column=1, value=d.strftime("%d.%m.%Y")).font = NF
    ws3.cell(row=r3, column=1).alignment = CEN
    ws3.cell(row=r3, column=2, value=ev).font = NF
    ws3.cell(row=r3, column=2).alignment = LFT
    ci = ws3.cell(row=r3, column=3, value=float(inc/M) if inc else None)
    ci.number_format = "#,##0.0"; ci.alignment = RGT
    ci.font = Font(size=8, color="1F6B3A") if inc else NF
    ce = ws3.cell(row=r3, column=4, value=float(exp/M) if exp else None)
    ce.number_format = "#,##0.0"; ce.alignment = RGT
    ce.font = Font(size=8, color="B01F1F") if exp else NF
    bal += inc - exp
    cb = ws3.cell(row=r3, column=5, value=float(bal/M))
    cb.number_format = "#,##0.0"; cb.alignment = RGT
    cb.font = Font(size=8, bold=True, color="B01F1F" if bal < 0 else "1F6B3A")
    cn = ws3.cell(row=r3, column=6, value=note)
    cn.font = Font(size=7, color="595959"); cn.alignment = LFT
    for k in range(1, 7):
        ws3.cell(row=r3, column=k).border = BOX
    if bal < 0:
        for k in range(1, 7):
            ws3.cell(row=r3, column=k).fill = PatternFill("solid", fgColor="FCE4EC")
    r3 += 1

for i, w in enumerate([12, 42, 13, 13, 14, 52], 1):
    ws3.column_dimensions[get_column_letter(i)].width = w
ws3.freeze_panes = "A5"

# настройки печати
for s in wb.worksheets:
    s.page_setup.orientation = "landscape"
    s.page_setup.paperSize = 8
    s.page_setup.fitToWidth = 1
    s.page_setup.fitToHeight = 0
    s.sheet_properties.pageSetUpPr.fitToPage = True
    s.page_margins.left = 0.25; s.page_margins.right = 0.25
    s.page_margins.top = 0.35; s.page_margins.bottom = 0.35

wb.save(OUT)
print("\n" + "=" * 90)
print("ГОТОВО")
print("=" * 90)
print(f"Листы: {wb.sheetnames}")
print(f"\nДенег пришло: {sum((e for _, _, e, _, _ in [(a,b,c,d,e) for a,b,c,d,e in EV if c]), D('0'))/M:,.1f}") if False else None
tin = sum((x[2] for x in EV), D("0"))
tex = sum((x[3] for x in EV), D("0"))
print(f"Приходы:  {tin/M:>10,.1f} млн")
print(f"Расходы:  {tex/M:>10,.1f} млн")
print(f"Сальдо:   {(tin-tex)/M:>+10,.1f} млн")
print(f"Минимум:  {min((sum((EV[i][2]-EV[i][3] for i in range(k+1)), D('0')) for k in range(len(EV))), key=lambda x: x)/M:>+10,.1f} млн")
