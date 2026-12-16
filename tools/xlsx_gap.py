# -*- coding: utf-8 -*-
"""Лист 3: кассовый разрыв декабря-января."""
import sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
M = D("1000000"); NDS = D("1.22")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\17_График_работ_и_ДДС.xlsx"

PRICE = D("1630000000"); AVANS = Q2(PRICE * D("0.30"))
SUB_ZIM = D("470000000"); SUB_GNB = D("420000000")
TECH = D("195000000")

wb = load_workbook(OUT)
if "Разрыв января" in wb.sheetnames:
    del wb["Разрыв января"]
ws = wb.create_sheet("Разрыв января")
ws.sheet_view.showGridLines = False

NAVY = "1F3864"; RED = "B01F1F"; GRN = "1F6B3A"
T = Font(bold=True, size=14, color=NAVY)
S = Font(size=9, italic=True, color="595959")
B = Font(bold=True, size=10)
N = Font(size=9)
HF = Font(bold=True, color="FFFFFF", size=9)
thin = Side(style="thin", color="BFBFBF")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LEFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RIGHT = Alignment(horizontal="right", vertical="center")
REDF = Font(size=9, color=RED, bold=True)
GRNF = Font(size=9, color=GRN, bold=True)

ws["A1"] = "ХВАТИТ ЛИ АВАНСА ДО ПЕРВОГО АКТА"
ws["A1"].font = T
ws.merge_cells("A1:E1")
ws["A2"] = ("Игорь хочет в декабре: аванс субчикам 30 %, лизинг 35 %, закупку, ФОТ, логистику. "
            "Первый акт закрывается в середине февраля, деньги приходят в марте.")
ws["A2"].font = S
ws.merge_cells("A2:E2")

ws.column_dimensions["A"].width = 42
ws.column_dimensions["B"].width = 14
ws.column_dimensions["C"].width = 14
ws.column_dimensions["D"].width = 14
ws.column_dimensions["E"].width = 46

r = 4
def sec(title, color):
    global r
    ws.cell(row=r, column=1, value=title).font = B
    for c in range(1, 6):
        ws.cell(row=r, column=c).fill = PatternFill("solid", fgColor=color)
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=5)
    r += 1

def row(label, *vals, bold=False, fill=None, font=None):
    global r
    c = ws.cell(row=r, column=1, value=label)
    c.font = font or (B if bold else N); c.alignment = LEFT
    for i, v in enumerate(vals, 2):
        cc = ws.cell(row=r, column=i)
        if isinstance(v, (int, float)):
            cc.value = v; cc.number_format = "#,##0.0"
            cc.alignment = RIGHT; cc.font = font or (B if bold else N)
        else:
            cc.value = v; cc.alignment = LEFT
            cc.font = Font(size=8, color="595959")
        cc.border = BOX
        if fill: cc.fill = PatternFill("solid", fgColor=fill)
    c.border = BOX
    if fill: c.fill = PatternFill("solid", fgColor=fill)
    r += 1

# ---- 1. сколько аванса дойдёт
sec("1. СКОЛЬКО АВАНСА ДОЙДЁТ ДО ИГОРЯ", "E2EFDA")
row("Статья", "млн ₽", "", "", "Примечание", bold=True, fill="D9E2F3")
row("Аванс от заказчика (30 % от 1 630)", float(AVANS/M), "", "", "декабрь 2026", bold=True)
row("Минус доля Асгарда", -100.0, "", "", "скидка генподрядчика", font=REDF)
row("Остаток для Бикара", float((AVANS-100000000)/M), "", "", "", bold=True)
row("Минус 5 % Бикару (если берёт)", -19.4, "", "", "за транзит", font=REDF)
row("ДО ИГОРЯ ДОХОДИТ", float((AVANS-100000000)*D("0.95")/M), "", "", "худший случай", bold=True, fill="FFF2CC")

r += 1
# ---- 2. потребность
sec("2. ЧТО НУЖНО ЗАПЛАТИТЬ ДО СЕРЕДИНЫ ФЕВРАЛЯ", "FCE4EC")
row("Статья", "Лизинг 100 %", "", "Лизинг 70 %", "Примечание", bold=True, fill="D9E2F3")

items = [
    ("Аванс субчику «зимник» 30 %", D("470000000")*D("0.30"), D("470000000")*D("0.30"),
     "470 млн × 30 %, без него не начнёт дорогу"),
    ("Аванс субчику «ГНБ» 30 %", D("420000000")*D("0.30"), D("420000000")*D("0.30"),
     "420 млн × 30 %, старт в феврале"),
    ("Лизинг техники / покупка", TECH*D("0.35"), TECH*D("0.70")*D("0.35")+TECH*D("0.30"),
     "весь парк в лизинг / 70 % лизинг + 30 % наличными"),
    ("ФОТ декабрь + январь", D("28000000"), D("28000000"), "14 млн × 2 мес, 131 чел"),
    ("Мобилизация: тралы, доставка", D("40000000"), D("40000000"), "перебазировка на Ямал"),
    ("ГСМ декабрь + январь", D("18000000"), D("18000000"), "9 млн × 2 мес"),
    ("Лагерь, питание, охрана, связь", D("13000000"), D("13000000"), "6,5 млн × 2 мес"),
    ("Аванс поставщику кабеля", D("45000000"), D("45000000"), "160 км, срок 2–3 мес"),
    ("ППР, согласования, разрешения", D("8000000"), D("8000000"), "без ППР не начнут"),
]
t1 = D("0"); t2 = D("0")
for nm, a, b, why in items:
    t1 += a; t2 += b
    row(nm, float(a/M), "", float(b/M), why)

r0 = r
row("ИТОГО НУЖНО", float(t1/M), "", float(t2/M), "лизинг 100 % / лизинг 70 %", bold=True, fill="F8CBAD")

r += 1
# ---- 3. сравнение
sec("3. СРАВНЕНИЕ: ЕСТЬ И НУЖНО", "D9E2F3")
row("Сценарий", "Есть", "Нужно", "Дефицит", "Комментарий", bold=True, fill="B4C6E7")
scen = [
    ("Аванс целиком + лизинг 100 %", float(AVANS/M), float(t1/M), float((AVANS-t1)/M),
     "лучший расклад, аванс не режут"),
    ("Аванс целиком + лизинг 70 %", float(AVANS/M), float(t2/M), float((AVANS-t2)/M),
     "техника частично за наличные"),
    ("Минус Асгард + лизинг 100 %", float((AVANS-100000000)/M), float(t1/M),
     float((AVANS-100000000-t1)/M), "реальный вариант"),
    ("Минус Асгард + лизинг 70 %", float((AVANS-100000000)/M), float(t2/M),
     float((AVANS-100000000-t2)/M), ""),
    ("Минус Асгард и Бикар + лизинг 100 %", float((AVANS-100000000)*D("0.95")/M),
     float(t1/M), float((AVANS-100000000)*D("0.95")/M-t1/M), "худший вариант"),
]
for nm, a, b, c, why in scen:
    row(nm, a, b, c, why, font=REDF if c < 0 else GRNF)

r += 1
# ---- 4. что в марте
sec("4. ПРИХОД В МАРТЕ ПО ПЕРВОМУ АКТУ", "FFF2CC")
ZIM = D("152560640") + D("13500000") + D("8000000")
ACT = ZIM * NDS
RECV = ACT * D("0.70")
row("Зимник 120 км + переправы + переходы", float(ZIM/M), "", "", "работы без НДС")
row("Акт КС-2 с НДС", float(ACT/M), "", "", "")
row("Минус зачёт аванса 30 %", float(-ACT*D("0.30")/M), "", "", "")
row("ПОЛУЧИМ В МАРТЕ", float(RECV/M), "", "", "", bold=True, fill="FFF2CC")

r += 1
# ---- 5. хронология
sec("5. ХРОНОЛОГИЯ КАССОВОГО РАЗРЫВА (аванс минус Асгард, лизинг 100 %)", "FCE4EC")
net = AVANS - D("100000000")
jan = D("29500000")
o1 = net - t1
o2 = o1 - jan
o3 = o2 - jan
o4 = o3 + RECV
row("Период", "Приход", "Расход", "Остаток", "Комментарий", bold=True, fill="D9E2F3")
row("Декабрь 2026", float(net/M), float(-t1/M), float(o1/M), "аванс получен, всё оплачено",
    font=REDF if o1 < 0 else None)
row("Январь 2027", 0.0, float(-jan/M), float(o2/M), "ФОТ, ГСМ, лагерь", font=REDF if o2 < 0 else None)
row("Февраль 2027", 0.0, float(-jan/M), float(o3/M), "зимник готов, акт закрыт",
    font=REDF if o3 < 0 else None)
row("Март 2027", float(RECV/M), 0.0, float(o4/M), "первый акт оплачен",
    font=REDF if o4 < 0 else GRNF)

r += 1
# ---- 6. как закрыть
sec("6. ЧЕМ ЗАКРЫТЬ ДЫРУ", "E2EFDA")
row("Мера", "Даёт, млн ₽", "", "", "Как", bold=True, fill="C6E0B4")
fixes = [
    ("Аванс субчику ГНБ не в декабре, а в январе", 63.0, "он стартует в феврале, не в декабре"),
    ("Весь парк техники в лизинг вместо покупки", 58.5, "аванс 35 % вместо 100 % стоимости"),
    ("Кабель с оплатой 50 % по факту поставки", 45.0, "отсрочка поставщику"),
    ("Аванс заказчика 40 % вместо 30 %", 163.0, "тогда дыра закрывается полностью"),
    ("Банковская гарантия на аванс субчику", 0.0, "не деньгами, но снижает риск"),
]
tf = D("0")
for nm, v, how in fixes:
    tf += D(str(v))
    row(nm, float(v), "", "", how)
row("ИТОГО МОЖНО ЗАКРЫТЬ", float(tf/M), "", "", "", bold=True, fill="C6E0B4")

r += 2
ws.cell(row=r, column=1, value="ВЫВОД").font = Font(bold=True, size=11, color=NAVY)
r += 1
for line_txt in [
    "Аванса НЕ ХВАТАЕТ. При лучшем раскладе дефицит 36 млн, при реальном — 98 млн, при худшем — 118 млн.",
    "Субчикам нужно 267 млн (30 % от 890), иначе зимник не начнут в декабре.",
    "Лизинг требует 35 % аванса: 68 млн если весь парк, или 48 млн + 58 млн наличными.",
    "Кабель надо заказать в январе — 45 млн, иначе не успеют к февралю.",
    "ФОТ 131 человека — 59 млн за декабрь-февраль.",
    "Мобилизация на Ямал — 40 млн.",
    "Первый акт в марте даёт только 148,6 млн, и это уже после вычета аванса.",
]:
    ws.cell(row=r, column=1, value="•  " + line_txt).font = Font(size=9)
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=5)
    r += 1

ws.page_setup.orientation = "landscape"
ws.page_setup.paperSize = 8
ws.page_setup.fitToWidth = 1
ws.page_setup.fitToHeight = 0
ws.sheet_properties.pageSetUpPr.fitToPage = True
ws.page_margins.left = 0.3; ws.page_margins.right = 0.3

wb.save(OUT)
print("Лист 3 «Разрыв января» добавлен")
print(f"Нужно до февраля: {t1/M:,.1f} (лизинг 100 %) / {t2/M:,.1f} (лизинг 70 %)")
print(f"Аванс минус Асгард: {(AVANS-100000000)/M:,.1f}")
print(f"Дефицит реальный: {(AVANS-100000000-t1)/M:+,.1f} млн")
print(f"Остаток на 1 марта: {o3/M:+,.1f}, после марта: {o4/M:+,.1f}")
