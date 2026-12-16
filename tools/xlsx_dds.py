# -*- coding: utf-8 -*-
"""Полная перестройка листа ДДС: корректный учёт аванса и зачёта."""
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
IGOR = "Игорь"; GNB = "Субподряд ГНБ"; ZIM = "Субподряд зимник"

W = [
    ("1.1", "Мобилизация, перебазировка техники", (2026,11), (2026,12), IGOR, D("38000000")),
    ("1.2", "Подготовка лагеря ВЗиС №2 (ПК 806)", (2026,12), (2027,1), IGOR, D("32000000")),
    ("2.1", "Устройство зимней автодороги 120 км", (2026,12), (2027,1), ZIM, D("152560640")),
    ("2.2", "Ледовые переправы 14 шт", (2026,12), (2027,1), ZIM, D("13500000")),
    ("2.3", "Переходы через газопровод 7 шт / 3 места", (2026,12), (2027,1), ZIM, D("8000000")),
    ("2.4", "Развозка песка и плит КОТ (80 дней)", (2027,1), (2027,4), ZIM, D("45000000")),
    ("2.5", "Содержание зимника, сезон 1 (5 мес)", (2027,1), (2027,5), ZIM, D("112453705")),
    ("2.6", "Монтаж КОТ 62 шт + траншеи на водных преградах", (2027,1), (2027,3), ZIM, D("62000000")),
    ("2.7", "Рекультивация 86,5 га", (2027,6), (2027,9), ZIM, D("24000000")),
    ("2.8", "Содержание зимника, сезон 2 (6 мес)", (2027,12), (2028,5), ZIM, D("112453705")),
    ("3.1", "ГНБ: 16 переходов, 4 778 м", (2027,2), (2027,5), GNB, D("275409836")),
    ("3.2", "Труба ПЭ, затяжка, КОТ на переходах", (2027,3), (2027,5), GNB, D("68852459")),
    ("4.1", "Траншея: колонна №1 (ПК 0 – ПК 806)", (2027,2), (2027,3), IGOR, D("66300000")),
    ("4.2", "Траншея: колонна №2 (ПК 806 – ПК 1433)", (2027,2), (2027,3), IGOR, D("66300000")),
    ("4.3", "Укладка кабеля 160,18 км + сигнальная лента", (2027,2), (2027,4), IGOR, D("106000000")),
    ("4.4", "Обратная засыпка, планировка", (2027,3), (2027,4), IGOR, D("14700000")),
    ("5.1", "Монтаж муфт 81 шт, сварка оптоволокна", (2027,4), (2027,6), IGOR, D("36300000")),
    ("5.2", "Монтаж КИП 528 шт, заземление", (2027,4), (2027,6), IGOR, D("30300000")),
    ("6.1", "Измерения ВОЛС, ПНР 72 ч", (2027,6), (2027,7), IGOR, D("23000000")),
    ("6.2", "Устранение замечаний, сдача", (2027,9), (2027,11), IGOR, D("30000000")),
]
TOT = sum(x[5] for x in W)
RESERVE = PRICE_NO - TOT

MONTHS = [(2026,11), (2026,12)] + [(2027,m) for m in range(1,13)] + [(2028,m) for m in range(1,7)]
def mkey(y,m): return y*12+m
def span(a,b): return mkey(*b) - mkey(*a) + 1

AVANS = Q2(PRICE_VAT * D("0.30"))          # 489,0 млн с НДС
PAY_LAG = 2

# ---- распределение работ по месяцам
def distribute(keyfunc):
    out = {}
    for code, name, a, b, who, amt in W:
        n = span(a, b)
        for k in range(n):
            mm = mkey(*a) + k
            tgt = keyfunc(mm)
            out[tgt] = out.get(tgt, D("0")) + amt / D(n)
    return out

def add_month(mm, delta):
    y, m = divmod(mm - 1, 12)
    return (y, m + 1 + delta if m + 1 + delta <= 12 else None)

# работы по факту выполнения (без НДС)
work_by = {}
for code, name, a, b, who, amt in W:
    n = span(a, b)
    for k in range(n):
        mm = mkey(*a) + k
        y, m = divmod(mm - 1, 12)
        work_by[(y, m+1)] = work_by.get((y, m+1), D("0")) + amt / D(n)

# оплата с лагом (с НДС): масштабируем на всю цену
scale = PRICE_VAT / (TOT * D("1.22"))
pay_by = {}
for (y, m), v in work_by.items():
    tgt = mkey(y, m) + PAY_LAG
    yy, mo = divmod(tgt - 1, 12)
    key = (yy, mo + 1)
    pay_by[key] = pay_by.get(key, D("0")) + v * scale
# добавляем резерв в хвост
lastkey = max(pay_by)
pay_by[lastkey] = pay_by.get(lastkey, D("0")) + (PRICE_VAT - sum(pay_by.values(), D("0")))

print(f"Работы всего: {TOT/M:,.1f} млн без НДС")
print(f"Оплата по актам всего: {sum(pay_by.values(), D('0'))/M:,.1f} млн с НДС")
print(f"Аванс: {AVANS/M:,.1f} млн")
print(f"Проверка: аванс + оплата = {(AVANS + sum(pay_by.values(), D('0')))/M:,.1f} "
      f"(должно быть {PRICE_VAT/M:,.1f} + аванс зачитывается)")
print(f"Чистыми должно быть: {PRICE_VAT/M:,.1f}")

# ---- пересозидаем лист
wb = load_workbook(OUT)
if "ДДС" in wb.sheetnames:
    del wb["ДДС"]
ws = wb.create_sheet("ДДС")
ws.sheet_view.showGridLines = False

T = Font(bold=True, size=14, color="1F3864")
S = Font(size=9, italic=True, color="595959")
B = Font(bold=True, size=10)
N = Font(size=9)
H = Font(bold=True, color="FFFFFF", size=8)
thin = Side(style="thin", color="BFBFBF")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LEFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RIGHT = Alignment(horizontal="right", vertical="center")
REDF = Font(size=9, color="B01F1F")
GRNF = Font(size=9, color="1F6B3A")

ws["A1"] = "ГРАФИК ДВИЖЕНИЯ ДЕНЕЖНЫХ СРЕДСТВ"
ws["A1"].font = T
ws.merge_cells("A1:C1")
ws["A2"] = (f"Цена с НДС {PRICE_VAT/M:,.0f} млн ₽. Аванс 30 % = {AVANS/M:,.0f} млн. "
            f"Оплата по актам КС-2 через {PAY_LAG} мес. Зарплата ежемесячно. "
            f"Субподрядчикам — через 1 мес после их актов.")
ws["A2"].font = S
ws.merge_cells("A2:C2")

NC = 3 + len(MONTHS) + 1   # до ИТОГО
ws.column_dimensions["A"].width = 7
ws.column_dimensions["B"].width = 40
ws.column_dimensions["C"].width = 16
for j in range(len(MONTHS)):
    ws.column_dimensions[get_column_letter(4 + j)].width = 4.3
ws.column_dimensions[get_column_letter(4 + len(MONTHS))].width = 12

r = 4
def section(title, color):
    global r
    ws.cell(row=r, column=1, value=title).font = B
    for c in range(1, NC + 1):
        ws.cell(row=r, column=c).fill = PatternFill("solid", fgColor=color)
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=NC)
    r += 1

def header():
    global r
    cells = ["", "Статья", "Кто"] + [f"{m:02d}.{str(y)[2:]}" for y, m in MONTHS] + ["ИТОГО"]
    for i, h in enumerate(cells, 1):
        c = ws.cell(row=r, column=i, value=h)
        if h:
            c.font = H; c.fill = PatternFill("solid", fgColor="1F3864")
            c.alignment = CEN; c.border = BOX
        elif i <= NC:
            c.border = BOX
    ws.row_dimensions[r].height = 26
    r += 1

def line(label, who, values, fill=None, font=None, bold_total=False, fmt="#,##0.0"):
    global r
    ws.cell(row=r, column=2, value=label).font = font or N
    ws.cell(row=r, column=2).alignment = LEFT
    ws.cell(row=r, column=3, value=who).font = Font(size=8); ws.cell(row=r, column=3).alignment = CEN
    total = D("0")
    for j, (y, m) in enumerate(MONTHS):
        v = values.get((y, m), D("0"))
        total += v
        cell = ws.cell(row=r, column=4 + j)
        if v:
            cell.value = float(v / M); cell.number_format = fmt
            cell.font = font or N
        cell.border = BOX; cell.alignment = RIGHT
        if fill: cell.fill = PatternFill("solid", fgColor=fill)
    tc = ws.cell(row=r, column=4 + len(MONTHS), value=float(total / M))
    tc.number_format = fmt
    tc.font = B if bold_total else (font or N)
    tc.alignment = RIGHT
    tc.border = BOX
    if fill: tc.fill = PatternFill("solid", fgColor=fill)
    for c in (1, 2, 3):
        ws.cell(row=r, column=c).border = BOX
        if fill: ws.cell(row=r, column=c).fill = PatternFill("solid", fgColor=fill)
    r += 1
    return total

# ======================================================== 1. ПОСТУПЛЕНИЯ
section("1. ПОСТУПЛЕНИЯ ОТ ЗАКАЗЧИКА", "E2EFDA")
header()
av_by = {(2026, 12): AVANS}
line("Аванс (30 % от цены, декабрь 2026)", "заказчик", av_by, fill="FFF2CC", bold_total=True)
line("Оплата по актам КС-2 (с НДС, лаг 2 мес)", "заказчик", pay_by, bold_total=True)
# зачёт аванса — равными долями в 2027 по месяцам с оплатой
zach = {}
months_with_pay = sorted([k for k, v in pay_by.items() if v > 0 and k[0] == 2027])
nz = len(months_with_pay) or 1
for k in months_with_pay:
    zach[k] = -(AVANS / D(nz))
line("Зачёт аванса (−)", "", zach, font=REDF, bold_total=True)

net = {}
for k in set(list(av_by) + list(pay_by) + list(zach)):
    net[k] = av_by.get(k, D("0")) + pay_by.get(k, D("0")) + zach.get(k, D("0"))
tn = line("ЧИСТЫЕ ПОСТУПЛЕНИЯ", "", net, fill="C6E0B4", bold_total=True)
print(f"Итого чистых поступлений: {tn/M:,.1f} млн (должно быть {PRICE_VAT/M:,.1f})")

r += 1

# ======================================================== 2. РАСХОДЫ
section("2. РАСХОДЫ", "FCE4EC")
header()

# субподрядчики — оплата через 1 мес после актов
sub_pay = {}
for code, name, a, b, who, amt in W:
    if who == IGOR: continue
    n = span(a, b)
    for k in range(n):
        mm = mkey(*a) + k
        tgt = mm + 1
        yy, mo = divmod(tgt - 1, 12)
        key = (yy, mo + 1)
        sub_pay[key] = sub_pay.get(key, D("0")) + amt / D(n) * D("1.22")

for who, lbl in [(ZIM, "Субподрядчик «зимник» (с НДС)"),
                 (GNB, "Субподрядчик «ГНБ» (с НДС)")]:
    vals = {}
    for code, name, a, b, w, amt in W:
        if w != who: continue
        n = span(a, b)
        for k in range(n):
            mm = mkey(*a) + k
            tgt = mm + 1
            yy, mo = divmod(tgt - 1, 12)
            key = (yy, mo + 1)
            vals[key] = vals.get(key, D("0")) + amt / D(n) * D("1.22")
    line(lbl, "субподряд", vals, bold_total=True)

# зарплата — равномерно по работам Игоря + ИТР
FOT_MONTH = D("14000000")     # ~131 чел, в среднем
fot = {}
for (y, m) in MONTHS:
    if (y, m) >= (2026, 12) and (y, m) <= (2027, 11):
        fot[(y, m)] = FOT_MONTH
line("Зарплата + налоги (≈131 чел)", "Игорь", fot, bold_total=True)

# материалы — кабель в феврале-марте
mat = {(2027, 2): D("45000000"), (2027, 3): D("45000000")}
line("Материалы: кабель, муфты, КИП, лента", "Игорь", mat, bold_total=True)

# техника, ГСМ, содержание
tech = {}
for (y, m) in MONTHS:
    if (2026, 12) <= (y, m) <= (2027, 11):
        tech[(y, m)] = D("9000000")
line("ГСМ, ремонт, содержание техники", "Игорь", tech, bold_total=True)

# прочие: лагерь, питание, охрана, связь, ИД
other = {}
for (y, m) in MONTHS:
    if (2026, 12) <= (y, m) <= (2027, 11):
        other[(y, m)] = D("6500000")
line("Лагерь, питание, охрана, связь, ИД", "Игорь", other, bold_total=True)

# налоги (НДС к уплате, налог на прибыль)
taxes = {}
for k, v in pay_by.items():
    if k[0] in (2027, 2028):
        taxes[k] = v / D("1.22") * D("0.22") / D("1.2")
line("НДС и налоги к уплате", "", taxes, bold_total=True)

# считаем суммарный расход
all_exp = {}
for dct in (sub_pay, fot, mat, tech, other, taxes):
    for k, v in dct.items():
        all_exp[k] = all_exp.get(k, D("0")) + v
te = line("ИТОГО РАСХОДЫ", "", all_exp, fill="F8CBAD", bold_total=True)

r += 1
# ======================================================== 3. БАЛАНС
section("3. ДЕНЕЖНЫЙ ПОТОК И ОСТАТОК", "D9E2F3")
header()
flow = {}
for k in set(list(net) + list(all_exp)):
    flow[k] = net.get(k, D("0")) - all_exp.get(k, D("0"))
tf = line("Чистый поток за месяц", "", flow, bold_total=True)

# накопленный остаток
cum = {}
run = D("0")
for j, (y, m) in enumerate(MONTHS):
    run += flow.get((y, m), D("0"))
    cum[(y, m)] = run
line("Остаток на конец месяца (накопл.)", "", cum, fill="BDD7EE", bold_total=True)

print(f"Итого расходов: {te/M:,.1f} млн")
print(f"Чистый поток: {tf/M:,.1f} млн")
print(f"Остаток на конец: {run/M:,.1f} млн")

# минимум и максимум остатка
mn = min(cum.items(), key=lambda x: x[1])
mx = max(cum.items(), key=lambda x: x[1])
print(f"Минимум остатка: {mn[1]/M:,.1f} млн в {mn[0][0]}-{mn[0][1]:02d}")
print(f"Максимум остатка: {mx[1]/M:,.1f} млн в {mx[0][0]}-{mx[0][1]:02d}")

# ======================================================== 4. ЛЕГЕНДА
r += 2
ws.cell(row=r, column=2, value="ДОПУЩЕНИЯ И КЛЮЧЕВЫЕ ТОЧКИ").font = B
r += 1
notes = [
    ("Аванс 30 % от цены", f"{AVANS/M:,.1f} млн, получен в декабре 2026"),
    ("Оплата по актам КС-2", "лаг 2 месяца после выполнения работ"),
    ("Зачёт аванса", "равными долями в течение 2027 года"),
    ("Субподрядчикам", "через 1 месяц после закрытия их актов"),
    ("Зарплата", f"{FOT_MONTH/M:,.1f} млн в месяц, 131 человек, декабрь 2026 – ноябрь 2027"),
    ("Кабель и материалы", "крупная закупка в феврале-марте 2027: 90 млн"),
    ("Минимальный остаток", f"{mn[1]/M:,.1f} млн в {mn[0][0]}-{mn[0][1]:02d} — точка риска"),
    ("Максимальный остаток", f"{mx[1]/M:,.1f} млн в {mx[0][0]}-{mx[0][1]:02d}"),
]
for lbl, txt in notes:
    ws.cell(row=r, column=2, value=lbl).font = Font(size=9, bold=True)
    ws.cell(row=r, column=3, value=txt).font = Font(size=9)
    ws.merge_cells(start_row=r, start_column=3, end_row=r, end_column=10)
    r += 1

ws.freeze_panes = "D6"
wb.save(OUT)
print("\nсохранено:", OUT)
