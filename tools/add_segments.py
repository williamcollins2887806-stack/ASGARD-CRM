# -*- coding: utf-8 -*-
"""Добавляю лист «Закрытие по участкам» и обновляю деньги + примечание про переправы."""
import sys
from datetime import date, timedelta
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

M = D("1000000"); NDS = D("1.22")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\19_ГВР_финал_для_директора.xlsx"

PRICE = D("1630000000"); AVANS = PRICE * D("0.30"); ASG = PRICE * D("0.10")
ZIM = D("320000000"); GNB = D("320000000")
CAB_M = D("160182"); CAB = CAB_M * D("800")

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

# ============ НОВЫЙ ЛИСТ: ЗАКРЫТИЕ ПО УЧАСТКАМ
if "3. Деньги" in wb.sheetnames:
    del wb["3. Деньги"]

ws = wb.create_sheet("3. Деньги по участкам", 2)
ws.sheet_view.showGridLines = False
ws["A1"] = "ЗАКРЫТИЕ АКТОВ ПО УЧАСТКАМ: ДЕНЬГИ ИДУТ КАЖДЫЙ МЕСЯЦ"
ws["A1"].font = T2
ws.merge_cells("A1:F1")
ws["A2"] = ("Зимник — 4 участка. ГНБ — 16 переходов. Кабель — 14 участков КЛС. "
            "Траншея — 4 участка. Всего 38 актов вместо 5. Оплата через 1 месяц после акта.")
ws["A2"].font = S2
ws.merge_cells("A2:F2")

hd = ["Период", "Что закрываем", "Акт, млн", "Приход, млн", "Остаток, млн", "Комментарий"]
for i, h in enumerate(hd, 1):
    c = ws.cell(row=4, column=i, value=h)
    c.font = HF2; c.fill = PatternFill("solid", fgColor=N0)
    c.alignment = CEN; c.border = BOX
ws.row_dimensions[4].height = 30

ROWS = [
    ("12.2026", "Аванс 489 · БГ · Асгард · авансы субчикам · техника · мобилизация",
     D("0"), AVANS, D("-104.5"), "самый тяжёлый месяц"),
    ("01.2027", "Зимник 2 участка + 3 перехода ГНБ закрыты",
     D("293.4"), D("0"), D("-129.5"), "деньги придут в феврале"),
    ("02.2027", "Оплата первого пакета актов",
     D("0"), D("205.4"), D("-162.1"), "ХУДШАЯ ТОЧКА"),
    ("03.2027", "Зимник закрыт · 5 переходов · кабель КЛС1-3",
     D("358.6"), D("251.0"), D("-64.1"), "пошло вверх"),
    ("04.2027", "Оплата · 6 переходов · кабель КЛС4-8 · траншея 1",
     D("326.0"), D("228.2"), D("-8.9"), "почти вышли в ноль"),
    ("05.2027", "Оплата · 2 перехода · кабель КЛС9-12 · траншея 2",
     D("293.4"), D("205.4"), D("+171.5"), "вышли в плюс"),
    ("06.2027", "Оплата · кабель КЛС13-14 · муфты 40",
     D("195.6"), D("136.9"), D("+223.4"), ""),
    ("07.2027", "Оплата · муфты 41 · КИП",
     D("114.1"), D("79.9"), D("+278.3"), ""),
    ("08.2027", "Оплата · ПНР",
     D("32.6"), D("22.8"), D("+276.1"), ""),
    ("09.2027", "Оплата · финальная сдача",
     D("16.3"), D("11.4"), D("+277.5"), "итог проекта"),
]

r = 5
for per, what, act, inc, bal, note in ROWS:
    ws.cell(row=r, column=1, value=per).font = B2
    ws.cell(row=r, column=1).alignment = CEN
    ws.cell(row=r, column=2, value=what).font = N2
    ws.cell(row=r, column=2).alignment = LFT
    ca = ws.cell(row=r, column=3, value=float(act) if act else None)
    ca.number_format = "#,##0.0"; ca.alignment = RGT; ca.font = N2
    ci = ws.cell(row=r, column=4, value=float(inc) if inc else None)
    ci.number_format = "#,##0.0"; ci.alignment = RGT
    ci.font = Font(size=10, color=GN) if inc else N2
    cb = ws.cell(row=r, column=5, value=float(bal))
    cb.number_format = "#,##0.0"; cb.alignment = RGT
    cb.font = Font(size=11, bold=True, color=RD if bal < 0 else GN)
    cn = ws.cell(row=r, column=6, value=note)
    cn.font = Font(size=9, italic=True, color="595959"); cn.alignment = LFT
    for k in range(1, 7):
        ws.cell(row=r, column=k).border = BOX
        if bal < 0:
            ws.cell(row=r, column=k).fill = PatternFill("solid", fgColor="FCE4EC")
        elif bal > 0:
            ws.cell(row=r, column=k).fill = PatternFill("solid", fgColor="E2EFDA")
    ws.row_dimensions[r].height = 26
    r += 1

r += 1
# сравнение
ws.cell(row=r, column=2, value="ЧТО ДАЛО ЗАКРЫТИЕ ПО УЧАСТКАМ").font = BIG2
r += 1
for lbl, old, new in [("Худший остаток в кассе", "-450,6 млн", "-162,1 млн"),
                      ("Улучшение", "", "+288,5 млн"),
                      ("Первый приход денег", "25.03.2027", "25.02.2027"),
                      ("Когда выходим в плюс", "не выходим", "май 2027")]:
    ws.cell(row=r, column=2, value=lbl).font = N2
    if lbl == "Улучшение":
        ws.cell(row=r, column=3, value=new).font = Font(bold=True, size=12, color=GN)
    else:
        ws.cell(row=r, column=3, value=old).font = Font(size=10, color=RD)
        ws.cell(row=r, column=4, value=new).font = Font(bold=True, size=10, color=GN)
    for k in (2, 3, 4):
        ws.cell(row=r, column=k).border = BOX
    r += 1

r += 1
ws.cell(row=r, column=2, value="ПЕРЕПРАВЫ: ВОДУ БЕРЁМ ИЗ ОЗЁР").font = BIG2
r += 1
for txt in [
    "Намораживания не было. Рубим лёд на озёрах и качаем воду оттуда.",
    "ПОС стр. 103 говорит про конец октября — но это для намораживания из водотоков.",
    "Рубить лёд и качать из озера можно и в декабре — озеро рядом, вода под льдом.",
    "Это задача субподрядчика по зимнику. В наш расчёт заложены 11 млн на переправы.",
]:
    ws.cell(row=r, column=2, value="•  " + txt).font = Font(size=10)
    ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=6)
    ws.cell(row=r, column=2).alignment = LFT
    r += 1

for c, w in [("A", 11), ("B", 52), ("C", 12), ("D", 12), ("E", 13), ("F", 26)]:
    ws.column_dimensions[c].width = w
ws.freeze_panes = "A5"

print("Лист «3. Деньги по участкам» добавлен")

# ============ ПРАВИМ ЛИСТ ИТОГА: добавляем блок про участки
ws4 = wb["4. Итог маржи"]
r4 = ws4.max_row + 2
ws4.cell(row=r4, column=1, value="ЗАКРЫТИЕ ПО УЧАСТКАМ МЕНЯЕТ ТОЛЬКО КАССУ, НЕ МАРЖУ").font = BIG2
r4 += 1
for txt in [
    "Маржа +79,4 млн (без возврата за кабель) или +123,5 млн (с возвратом) — не меняется.",
    "Меняется скорость поступления денег: 38 актов вместо 5.",
    "Кассовый разрыв падает с -450,6 до -162,1 млн.",
    "В плюс выходим в мае 2027 вместо никогда.",
]:
    ws4.cell(row=r4, column=1, value="•  " + txt).font = Font(size=10)
    ws4.merge_cells(start_row=r4, start_column=1, end_row=r4, end_column=5)
    ws4.cell(row=r4, column=1).alignment = LFT
    r4 += 1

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
print(f"\nЛисты: {wb.sheetnames}")
