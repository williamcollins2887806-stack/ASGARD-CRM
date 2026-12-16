# -*- coding: utf-8 -*-
"""Калькуляция для директора в Excel: 3 листа — техника, деньги, риски."""
import json, os, sys
from decimal import Decimal as D
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, PatternFill, Border, Side
from openpyxl.utils import get_column_letter

sys.stdout.reconfigure(encoding="utf-8")
HERE = os.path.dirname(os.path.abspath(__file__))
OUTDIR = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС"
os.makedirs(OUTDIR, exist_ok=True)
C = json.load(open(os.path.join(HERE, "_calc_director.json"), encoding="utf-8"))
L = json.load(open(os.path.join(HERE, "_lsr2.json"), encoding="utf-8"))
n = lambda v: D(str(v))
def money(v, kop=False):
    v = n(v); s = f"{v:,.2f}" if kop else f"{v:,.0f}"
    return s.replace(",", " ").replace(".", ",")

thin = Side(style="thin", color="808080"); box = Border(left=thin, right=thin, top=thin, bottom=thin)
HDR = PatternFill("solid", fgColor="1F3864")
GREEN_F = PatternFill("solid", fgColor="E2EFDA")
RED_F = PatternFill("solid", fgColor="FCE4EC")
YEL_F = PatternFill("solid", fgColor="FFF2CC")
BLUE_F = PatternFill("solid", fgColor="D9E2F3")

wb = Workbook()

# ============================================================ ЛИСТ 1: ГЛАВНОЕ
ws = wb.active; ws.title = "1. Главное"
ws.column_dimensions["A"].width = 4
ws.column_dimensions["B"].width = 58
ws.column_dimensions["C"].width = 20
ws.column_dimensions["D"].width = 20
ws.column_dimensions["E"].width = 52

ws.merge_cells("A1:E1")
ws["A1"] = "ТЕНДЕР «БОВАНЕНКОВО – УХТА, III НИТКА. ЭТАП 8.1.1»"
ws["A1"].font = Font(bold=True, size=16, color="1F3864")
ws["A1"].alignment = Alignment(horizontal="center")
ws.row_dimensions[1].height = 26

ws.merge_cells("A2:E2")
ws["A2"] = "Калькуляция для принятия решения. Смета по ФЕР-2020, полное прочтение ПОС (242 стр.)"
ws["A2"].font = Font(size=10, italic=True, color="666666")
ws["A2"].alignment = Alignment(horizontal="center")

r = 4
def section(title, fill=BLUE_F):
    global r
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=5)
    c = ws.cell(row=r, column=1, value=title)
    c.font = Font(bold=True, size=12, color="1F3864"); c.fill = fill
    r += 1

def row(label, val, comment="", bold=False, fill=None, color=None):
    global r
    ws.cell(row=r, column=2, value=label).font = Font(bold=bold, size=10)
    ws.cell(row=r, column=2).alignment = Alignment(wrap_text=True, vertical="top")
    c = ws.cell(row=r, column=3, value=val)
    c.font = Font(bold=bold, size=10, color=color or "000000")
    c.alignment = Alignment(horizontal="right", vertical="top")
    if comment:
        ws.merge_cells(start_row=r, start_column=4, end_row=r, end_column=5)
        cc = ws.cell(row=r, column=4, value=comment)
        cc.font = Font(size=9, color="555555")
        cc.alignment = Alignment(wrap_text=True, vertical="top")
    if fill:
        for cc_ in range(2, 6): ws.cell(row=r, column=cc_).fill = fill
    for cc_ in range(2, 6): ws.cell(row=r, column=cc_).border = box
    r += 1

section("ГЛАВНЫЕ ЦИФРЫ")
row("Что нам предлагают (цена КП с НДС 22 %)", money(C["kp_vat"]), "то, что написано в КП № 11/402")
row("Цена без НДС", money(C["kp_no"]), "НДС 409 млн — государству, не подрядчику")
row("Минус скидка, которую они отдают нам", money(100000000), "это наша выгода как генподрядчика")
row("Их реальная выручка", money(C["kp_disc"]), bold=True, fill=YEL_F)
r += 1
row("Моя сметная себестоимость (по ФЕР)", money(C["total"]),
    "ЛСР по форме 421/пр, 18 позиций, ПОС прочитан целиком", bold=True, fill=YEL_F)
row("ИХ ПРИБЫЛЬ", money(C["margin"]),
    f"это {float(n(C['margin_pct'])):.1f} % от их выручки — вот реальный заработок", bold=True,
    fill=GREEN_F, color="1F6B3A")
row("Прибыль чистыми после налога 25 %", money(n(C["margin"]) * D("0.75")), "", bold=True, fill=GREEN_F)
r += 1

section("НАША ВЫГОДА КАК ГЕНПОДРЯДЧИКА")
row("Наша дельта (скидка)", money(C["our_delta"]), "фиксированная сумма, не зависит от их затрат")
row("Минус комиссия банковских гарантий", money(17573416), "БГ исполнения 10 % + БГ на аванс 30 %")
row("Минус страхование СМР", money(15000000), "обязательное условие договора")
row("Наша прибыль до налога", money(n(C["our_delta"]) - D("17573416") - D("15000000")))
row("НАША ПРИБЫЛЬ ЧИСТЫМИ", money(C["our_net"]),
    f"это {float(n(C['our_net'])/n(C['kp_no'])*100):.2f} % от цены договора", bold=True,
    fill=YEL_F, color="B01F1F")
r += 1
ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=5)
c = ws.cell(row=r, column=2,
            value="Главное: риск на нас 1,76 млрд и штраф 30 % за подлог документов = 527 млн. "
                  "Наша прибыль 50 млн. Соотношение риск/доход 1:10.")
c.font = Font(size=10, italic=True, color="B01F1F"); c.alignment = Alignment(wrap_text=True)
r += 2

section("НА ЧТО СМОТРЕТЬ ПЕРВЫМ ДЕЛОМ", RED_F)
notes = [
    "1. В папке НЕТ локальных смет от Бикара — только сводка на 1 листе. Мой ЛСР — независимая проверка.",
    "2. НЕТ проекта договора и НЕТ оферты на банковское сопровождение. Условия оплаты неизвестны.",
    "3. ПОС не даёт цифру протяжённости зимника — 120 км взяты из прил. 1 к КП.",
    "4. ПНР заказчик отдаёт отдельному подрядчику по конкурсу (ПОС п. 8.9) — 16 млн нам не достанутся.",
    "5. Песок: ПОС допускает «мягкий непучинистый грунт» вместо привозного песка. Скорее всего срежут.",
    "6. Вывоз 4 500 м³ грунта: объём из замечания заказчика, актами может не подтвердиться.",
]
for t in notes:
    ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=5)
    c = ws.cell(row=r, column=2, value=t)
    c.font = Font(size=9); c.alignment = Alignment(wrap_text=True)
    r += 1

# ============================================================ ЛИСТ 2: ТЕХНИКА
ws2 = wb.create_sheet("2. Техника")
heads = ["№", "Наименование", "Кол-во", "Цена новой, ₽", "Что делаем", "Обоснование (ПОС)"]
widths = [5, 46, 8, 16, 30, 52]
for c, (h, w) in enumerate(zip(heads, widths), 1):
    cell = ws2.cell(row=1, column=c, value=h)
    cell.fill = HDR; cell.font = Font(bold=True, color="FFFFFF", size=9)
    cell.alignment = Alignment(horizontal="center", wrap_text=True); cell.border = box
    ws2.column_dimensions[get_column_letter(c)].width = w
ws2.row_dimensions[1].height = 28

r2 = 2
for i, (name, cnt, price, action, why) in enumerate(C["mach"], 1):
    vals = [i, name, cnt, n(price), action, why]
    for c, v in enumerate(vals, 1):
        cell = ws2.cell(row=r2, column=c, value=v); cell.border = box; cell.font = Font(size=9)
        if c == 4: cell.number_format = "# ##0"; cell.alignment = Alignment(horizontal="right")
        elif c == 3: cell.alignment = Alignment(horizontal="center")
        else: cell.alignment = Alignment(wrap_text=True, vertical="top")
    fill = {"Купить": GREEN_F, "Лизинг": YEL_F, "Аренда": RED_F}.get(action)
    if fill: ws2.cell(row=r2, column=5).fill = fill
    r2 += 1

r2 += 1
ws2.merge_cells(start_row=r2, start_column=1, end_row=r2, end_column=6)
c = ws2.cell(row=r2, column=1, value="ИТОГИ ПО ТЕХНИКЕ")
c.font = Font(bold=True, size=11); c.fill = BLUE_F; r2 += 1
for label, cnt, val, note in (
    ("КУПИТЬ — остаётся в собственности", C["buy_n"], C["buy"], "амортизация 24 млн за проект, остаток ~45 млн"),
    ("ЛИЗИНГ — 20 % аванс + 18 % удорожание", C["lease_n"], C["lease"],
     f"аванс {money(C['leas_avans'])}, переплата {money(C['leas_over'])}"),
    ("АРЕНДА — не покупаем", C["rent_n"], C["rent"], "стоимость парка, аренда 2,5 %/мес × 10 мес"),
):
    ws2.cell(row=r2, column=2, value=label).font = Font(bold=True, size=10)
    ws2.cell(row=r2, column=3, value=cnt).alignment = Alignment(horizontal="center")
    ws2.cell(row=r2, column=4, value=n(val)).number_format = "# ##0"
    ws2.cell(row=r2, column=4).font = Font(bold=True)
    ws2.cell(row=r2, column=6, value=note).font = Font(size=8, italic=True)
    for cc in range(2, 7): ws2.cell(row=r2, column=cc).border = box
    r2 += 1

# ============================================================ ЛИСТ 3: ДЕНЬГИ
ws3 = wb.create_sheet("3. Куда уходят деньги")
heads = ["Статья", "Сумма, ₽", "Доля", "Что входит"]
widths = [46, 18, 10, 72]
for c, (h, w) in enumerate(zip(heads, widths), 1):
    cell = ws3.cell(row=1, column=c, value=h)
    cell.fill = HDR; cell.font = Font(bold=True, color="FFFFFF", size=9)
    cell.alignment = Alignment(horizontal="center"); cell.border = box
    ws3.column_dimensions[get_column_letter(c)].width = w

r3 = 2
TOTAL = n(C["total"])
for name, val, why in C["cost_lines"]:
    v = n(val)
    ws3.cell(row=r3, column=1, value=name).font = Font(size=10)
    c = ws3.cell(row=r3, column=2, value=v); c.number_format = "# ##0"; c.font = Font(size=10)
    p = ws3.cell(row=r3, column=3, value=float(v / TOTAL)); p.number_format = "0.0%"
    p.font = Font(size=10)
    ws3.cell(row=r3, column=4, value=why).font = Font(size=8, color="555555")
    ws3.cell(row=r3, column=4).alignment = Alignment(wrap_text=True)
    for cc in range(1, 5): ws3.cell(row=r3, column=cc).border = box
    r3 += 1

ws3.cell(row=r3, column=1, value="ИТОГО СЕБЕСТОИМОСТЬ БЕЗ НДС").font = Font(bold=True, size=11)
c = ws3.cell(row=r3, column=2, value=TOTAL); c.number_format = "# ##0"; c.font = Font(bold=True, size=11)
ws3.cell(row=r3, column=3, value=1.0).number_format = "0.0%"
for cc in range(1, 5):
    ws3.cell(row=r3, column=cc).fill = YEL_F; ws3.cell(row=r3, column=cc).border = box
r3 += 2

ws3.cell(row=r3, column=1, value="ДОХОД").font = Font(bold=True, size=11, color="1F3864")
r3 += 1
for label, val, note in (
    ("Их выручка (цена КП без НДС минус скидка)", C["kp_disc"], ""),
    ("Моя сметная себестоимость", C["total"], ""),
    ("ИХ ПРИБЫЛЬ", C["margin"], f"{float(n(C['margin_pct'])):.1f} % от выручки"),
    ("Прибыль чистыми (налог 25 %)", str(n(C["margin"]) * D("0.75")), ""),
):
    ws3.cell(row=r3, column=1, value=label).font = Font(size=10)
    c = ws3.cell(row=r3, column=2, value=n(val)); c.number_format = "# ##0"; c.font = Font(size=10)
    ws3.cell(row=r3, column=4, value=note).font = Font(size=9, italic=True)
    for cc in range(1, 5): ws3.cell(row=r3, column=cc).border = box
    r3 += 1
r3 += 1
for label, val, note in (
    ("НАША ДЕЛЬТА (скидка)", C["our_delta"], "фиксированная"),
    ("НАША ПРИБЫЛЬ ЧИСТЫМИ", C["our_net"], "после БГ, страхования и налога"),
):
    ws3.cell(row=r3, column=1, value=label).font = Font(bold=True, size=10)
    c = ws3.cell(row=r3, column=2, value=n(val)); c.number_format = "# ##0"; c.font = Font(bold=True)
    ws3.cell(row=r3, column=4, value=note).font = Font(size=9, italic=True)
    for cc in range(1, 5):
        ws3.cell(row=r3, column=cc).fill = GREEN_F; ws3.cell(row=r3, column=cc).border = box
    r3 += 1

# ============================================================ ЛИСТ 4: РИСКИ
ws4 = wb.create_sheet("4. Где срежут объёмы")
heads = ["Риск", "Вероятность", "Срез", "Статья", "Заложено, ₽", "Под риском, ₽", "Почему так"]
widths = [58, 13, 9, 24, 16, 16, 62]
for c, (h, w) in enumerate(zip(heads, widths), 1):
    cell = ws4.cell(row=1, column=c, value=h)
    cell.fill = HDR; cell.font = Font(bold=True, color="FFFFFF", size=9)
    cell.alignment = Alignment(horizontal="center", wrap_text=True); cell.border = box
    ws4.column_dimensions[get_column_letter(c)].width = w
ws4.row_dimensions[1].height = 30

r4 = 2
for name, prob, share, art, zalo, amt, why in C["risks"]:
    vals = [name, prob, share, art, n(zalo), n(amt), why]
    for c, v in enumerate(vals, 1):
        cell = ws4.cell(row=r4, column=c, value=v); cell.border = box; cell.font = Font(size=9)
        if c in (5, 6): cell.number_format = "# ##0"; cell.alignment = Alignment(horizontal="right")
        elif c in (2, 3): cell.alignment = Alignment(horizontal="center")
        else: cell.alignment = Alignment(wrap_text=True, vertical="top")
    fill = RED_F if prob == "90 %" else YEL_F
    ws4.cell(row=r4, column=2).fill = fill
    r4 += 1

r4 += 1
ws4.cell(row=r4, column=1, value="ИТОГО ПОД РИСКОМ СНИЖЕНИЯ").font = Font(bold=True, size=11)
c = ws4.cell(row=r4, column=6, value=n(C["risk_sum"])); c.number_format = "# ##0"; c.font = Font(bold=True, size=11)
for cc in range(1, 8):
    ws4.cell(row=r4, column=cc).fill = YEL_F; ws4.cell(row=r4, column=cc).border = box
r4 += 2

ws4.merge_cells(start_row=r4, start_column=1, end_row=r4, end_column=7)
c = ws4.cell(row=r4, column=1,
             value="ВЫВОД: 90 % — срежут почти наверняка (подтверждено текстом ПОС или замечанием заказчика). "
                   "50 % — срежут с вероятностью один к двум (объём уточнится в ППР или укладочной ведомости).")
c.font = Font(size=10, italic=True, color="B01F1F"); c.alignment = Alignment(wrap_text=True)
r4 += 2
ws4.merge_cells(start_row=r4, start_column=1, end_row=r4, end_column=7)
c = ws4.cell(row=r4, column=1,
             value="Если сбудется всё под 90 %: минус 120 млн из сметы. "
                   "Если сбудется и всё под 50 %: минус ещё 5 млн. "
                   "Тогда прибыль Бикара вырастет с 569 до 694 млн, а наша не изменится — "
                   "у нас фиксированная скидка.")
c.font = Font(size=10); c.alignment = Alignment(wrap_text=True)

out = os.path.join(OUTDIR, "02_Калькуляция_для_директора.xlsx")
for sh in wb.worksheets:
    sh.page_setup.orientation = "landscape"
    sh.page_setup.fitToWidth = 1
    sh.page_setup.fitToHeight = 0
    sh.sheet_properties.pageSetUpPr.fitToPage = True
wb.save(out)
print("XLSX:", out)
