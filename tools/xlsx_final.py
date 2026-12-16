# -*- coding: utf-8 -*-
"""Финальная сборка Excel: лист 1 график Ганта, лист 2 ДДС. Всё выверено."""
import sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
M = D("1000000"); NDS = D("1.22"); NDS_RATE = D("0.22")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\17_График_работ_и_ДДС.xlsx"

PRICE_VAT = D("1630000000"); PRICE_NO = Q2(PRICE_VAT / NDS)
SUB_VAT = D("890000000"); SUB_NO = Q2(SUB_VAT / NDS)
AVANS = Q2(PRICE_VAT * D("0.30"))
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

MONTHS = [(2026,11), (2026,12)] + [(2027,m) for m in range(1,13)] + [(2028,m) for m in range(1,10)]
assert len(MONTHS) >= 22, f"ось месяцев: {len(MONTHS)}"
MSET = set(MONTHS)
def chk_keys(d, name):
    bad = [k for k, v in d.items() if v and k not in MSET]
    assert not bad, f"{name}: {len(bad)} ключей вне оси: {sorted(bad)[:3]}"
def mk(y,m): return y*12+m
def dm(mm): y,mo = divmod(mm-1,12); return (y, mo+1)
def span(a,b): return mk(*b) - mk(*a) + 1

NAVY="1F3864"; BLUE="2E5395"; LIGHT="D9E2F3"; GREY="F2F2F2"
YEL="FFF2CC"; GRN="E2EFDA"; RED="FCE4EC"; ORG="FBE5D6"; GRN2="C6E0B4"; BLU2="BDD7EE"; ORG2="F8CBAD"
H_F = Font(bold=True, color="FFFFFF", size=8)
T_F = Font(bold=True, size=14, color=NAVY)
S_F = Font(size=9, italic=True, color="595959")
B_F = Font(bold=True, size=10)
N_F = Font(size=9)
thin = Side(style="thin", color="BFBFBF")
BOX = Border(left=thin, right=thin, top=thin, bottom=thin)
CEN = Alignment(horizontal="center", vertical="center", wrap_text=True)
LEFT = Alignment(horizontal="left", vertical="center", wrap_text=True)
RIGHT = Alignment(horizontal="right", vertical="center")

wb = Workbook()

# ===================================================== ЛИСТ 1: ГАНТ
ws = wb.active
ws.title = "График работ"
ws.sheet_view.showGridLines = False
ws["A1"] = "ГРАФИК ПРОИЗВОДСТВА РАБОТ"; ws["A1"].font = T_F
ws.merge_cells("A1:G1")
ws["A2"] = ("Магистральный газопровод Бованенково–Ухта. III нитка. ВОЛС. Этап 8.1.1. "
            "Три исполнителя: Игорь (свои силы), субподряд ГНБ, субподряд зимник")
ws["A2"].font = S_F; ws.merge_cells("A2:G2")
ws["A3"] = (f"Цена без НДС {PRICE_NO/M:,.1f} млн ₽  |  Сумма этапов {TOT/M:,.1f} млн ₽  |  "
            f"Резерв {RESERVE/M:,.1f} млн ₽  |  Срок: ноябрь 2026 – май 2028")
ws["A3"].font = S_F; ws.merge_cells("A3:G3")

HDR = 5
heads = ["Код", "Работа", "Исполнитель", "Начало", "Конец", "Дней", "Сумма, млн ₽"]
for i, h in enumerate(heads, 1):
    c = ws.cell(row=HDR, column=i, value=h)
    c.font = H_F; c.fill = PatternFill("solid", fgColor=NAVY); c.alignment = CEN; c.border = BOX
MS = len(heads) + 1
MN = {IGOR: GRN, GNB: LIGHT, ZIM: YEL}
for j, (y, m) in enumerate(MONTHS):
    c = ws.cell(row=HDR, column=MS+j, value=f"{m:02d}.{str(y)[2:]}")
    c.font = Font(bold=True, size=7, color="FFFFFF")
    c.fill = PatternFill("solid", fgColor=BLUE if y==2027 else "7F7F7F")
    c.alignment = CEN; c.border = BOX
    ws.column_dimensions[get_column_letter(MS+j)].width = 4.0

r = HDR + 1
for code, name, (y0,m0), (y1,m1), days, who, amt in W:
    ws.cell(row=r, column=1, value=code).font = N_F
    ws.cell(row=r, column=1).alignment = CEN
    ws.cell(row=r, column=2, value=name).font = N_F
    ws.cell(row=r, column=2).alignment = LEFT
    cw = ws.cell(row=r, column=3, value=who); cw.font = Font(size=8); cw.alignment = CEN
    cw.fill = PatternFill("solid", fgColor=MN[who])
    ws.cell(row=r, column=4, value=f"{m0:02d}.{y0}").alignment = CEN
    ws.cell(row=r, column=5, value=f"{m1:02d}.{y1}").alignment = CEN
    ws.cell(row=r, column=6, value=days).alignment = CEN
    ca = ws.cell(row=r, column=7, value=float(amt/M))
    ca.number_format = "#,##0.0"; ca.alignment = RIGHT; ca.font = Font(size=10, bold=True)
    for j, (y, m) in enumerate(MONTHS):
        cell = ws.cell(row=r, column=MS+j); cell.border = BOX
        if mk(y0,m0) <= mk(y,m) <= mk(y1,m1):
            cell.fill = PatternFill("solid", fgColor=MN[who])
    for ci in range(1, 8):
        ws.cell(row=r, column=ci).border = BOX
    r += 1

ws.cell(row=r, column=2, value="ИТОГО ПО ЭТАПАМ").font = B_F
ws.cell(row=r, column=7, value=float(TOT/M)).font = B_F
ws.cell(row=r, column=7).number_format = "#,##0.0"; ws.cell(row=r, column=7).alignment = RIGHT
for ci in range(1, 8):
    ws.cell(row=r, column=ci).fill = PatternFill("solid", fgColor=GREY); ws.cell(row=r, column=ci).border = BOX
r += 1
ws.cell(row=r, column=2, value="РЕЗЕРВ (непредвиденные + резерв генподряда)").font = Font(size=9, italic=True)
ws.cell(row=r, column=7, value=float(RESERVE/M)).font = Font(size=9, italic=True)
ws.cell(row=r, column=7).number_format = "#,##0.0"; ws.cell(row=r, column=7).alignment = RIGHT
r += 1
ws.cell(row=r, column=2, value="ЦЕНА БЕЗ НДС").font = B_F
ws.cell(row=r, column=7, value=float(PRICE_NO/M)).font = B_F
ws.cell(row=r, column=7).number_format = "#,##0.0"; ws.cell(row=r, column=7).alignment = RIGHT
for ci in range(1, 8):
    ws.cell(row=r, column=ci).fill = PatternFill("solid", fgColor=ORG); ws.cell(row=r, column=ci).border = BOX

r += 3
ws.cell(row=r, column=2, value="ИСПОЛНИТЕЛИ И ИХ БЮДЖЕТ").font = B_F
r += 1
for who, lbl in [(IGOR, "Игорь — свои силы: траншея, кабель, городок, муфты, ПНР"),
                 (GNB, "Субподрядчик ГНБ — 16 переходов, 4 778 м проходки"),
                 (ZIM, "Субподрядчик зимник — 120 км дороги, переправы, содержание 2 сезона")]:
    s = sum(x[6] for x in W if x[5] == who)
    ws.cell(row=r, column=2, value=lbl).font = Font(size=9)
    ws.cell(row=r, column=2).fill = PatternFill("solid", fgColor=MN[who])
    ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=6)
    c = ws.cell(row=r, column=7, value=float(s/M))
    c.font = Font(size=9, bold=True); c.number_format = "#,##0.0"; c.alignment = RIGHT
    r += 1

ws.column_dimensions["A"].width = 6
ws.column_dimensions["B"].width = 46
ws.column_dimensions["C"].width = 16
ws.column_dimensions["D"].width = 8
ws.column_dimensions["E"].width = 8
ws.column_dimensions["F"].width = 6
ws.column_dimensions["G"].width = 12
ws.freeze_panes = f"H{HDR+1}"
ws.row_dimensions[HDR].height = 30

# ===================================================== ЛИСТ 2: ДДС
ws2 = wb.create_sheet("Движение денег")
ws2.sheet_view.showGridLines = False
NC = 3 + len(MONTHS) + 1

ws2["A1"] = "ГРАФИК ДВИЖЕНИЯ ДЕНЕЖНЫХ СРЕДСТВ"; ws2["A1"].font = T_F
ws2.merge_cells("A1:C1")
ws2["A2"] = (f"Цена с НДС {PRICE_VAT/M:,.0f} млн ₽  |  Аванс 30 % = {AVANS/M:,.0f} млн  |  "
             f"Оплата по актам КС-2 с лагом 2 мес  |  Субподрядчикам через 1 мес после их актов")
ws2["A2"].font = S_F
ws2.merge_cells("A2:C2")
ws2["A3"] = "Все суммы в млн ₽. Раздел 1 и 2 — с НДС (денежные потоки), раздел 3 — сальдо."
ws2["A3"].font = S_F
ws2.merge_cells("A3:C3")

ws2.column_dimensions["A"].width = 5
ws2.column_dimensions["B"].width = 40
ws2.column_dimensions["C"].width = 14
for j in range(len(MONTHS)):
    ws2.column_dimensions[get_column_letter(4+j)].width = 4.2
ws2.column_dimensions[get_column_letter(4+len(MONTHS))].width = 11

def section(wsx, row, title, color):
    wsx.cell(row=row, column=1, value=title).font = B_F
    for c in range(1, NC+1):
        wsx.cell(row=row, column=c).fill = PatternFill("solid", fgColor=color)
    wsx.merge_cells(start_row=row, start_column=1, end_row=row, end_column=NC)
    return row + 1

def header(wsx, row):
    cells = ["", "Статья", "Кто"] + [f"{m:02d}.{str(y)[2:]}" for y, m in MONTHS] + ["ИТОГО"]
    for i, h in enumerate(cells, 1):
        c = wsx.cell(row=row, column=i, value=h)
        if h:
            c.font = Font(bold=True, color="FFFFFF", size=7)
            c.fill = PatternFill("solid", fgColor=NAVY); c.alignment = CEN; c.border = BOX
        elif i <= NC:
            c.border = BOX
    wsx.row_dimensions[row].height = 24
    return row + 1

def line(wsx, row, label, who, values, fill=None, font=None, bold=False):
    wsx.cell(row=row, column=2, value=label).font = font or N_F
    wsx.cell(row=row, column=2).alignment = LEFT
    c3 = wsx.cell(row=row, column=3, value=who); c3.font = Font(size=7); c3.alignment = CEN
    tot = sum((values.get((y, m), D("0")) for (y, m) in MONTHS), D("0"))
    for j, (y, m) in enumerate(MONTHS):
        v = values.get((y, m), D("0"))
        cell = wsx.cell(row=row, column=4+j)
        if v:
            cell.value = float(v/M); cell.number_format = "#,##0.0"
            cell.font = font or N_F
        cell.border = BOX; cell.alignment = RIGHT
        if fill: cell.fill = PatternFill("solid", fgColor=fill)
    tc = wsx.cell(row=row, column=4+len(MONTHS), value=float(tot/M))
    tc.number_format = "#,##0.0"; tc.font = B_F if bold else (font or N_F)
    tc.alignment = RIGHT; tc.border = BOX
    if fill: tc.fill = PatternFill("solid", fgColor=fill)
    for c in (1,2,3):
        wsx.cell(row=row, column=c).border = BOX
        if fill: wsx.cell(row=row, column=c).fill = PatternFill("solid", fgColor=fill)
    return row + 1, tot

# --- расчёты
work_by = {}
for code, name, a, b, days, who, amt in W:
    n = span(a, b)
    for k in range(n):
        key = dm(mk(*a) + k)
        work_by[key] = work_by.get(key, D("0")) + amt/D(n)

PAY_LAG = 2
pay_by = {}
for (y,m), v in work_by.items():
    key = dm(mk(y,m) + PAY_LAG)
    pay_by[key] = pay_by.get(key, D("0")) + v
# работы без НДС -> с НДС, затем масштаб на полную цену (включая резерв)
pay_by = {k: v * NDS for k, v in pay_by.items()}
tp0 = sum(pay_by.values(), D("0"))
kpay = PRICE_VAT / tp0
pay_by = {k: v * kpay for k, v in pay_by.items()}
assert abs(sum(pay_by.values(), D("0")) - PRICE_VAT) < D("1"), "оплата не равна цене"

chk_keys(pay_by, "оплата")
# зачёт аванса ровно на сумму аванса, пропорционально оплате
zach = {}
mw = [kk for kk in sorted(pay_by) if pay_by[kk] > 0]
tp = sum((pay_by[kk] for kk in mw), D("0"))
acc = D("0")
for i, kk in enumerate(mw):
    if i == len(mw) - 1:
        zach[kk] = -(AVANS - acc)
    else:
        v = AVANS * pay_by[kk] / tp
        zach[kk] = -v
        acc += v
assert abs(sum((-v for v in zach.values()), D("0")) - AVANS) < D("1"), "зачёт не сходится"

net = {}
for kk in set(list(pay_by) + list(zach) + [(2026,12)]):
    v = pay_by.get(kk, D("0")) + zach.get(kk, D("0"))
    if kk == (2026,12): v += AVANS
    net[kk] = v

sub_by = {}
for code, name, a, b, days, who, amt in W:
    if who == IGOR: continue
    n = span(a, b)
    for k in range(n):
        key = dm(mk(*a) + k + 1)
        sub_by[key] = sub_by.get(key, D("0")) + amt*D("1.22")/D(n)
chk_keys(sub_by, "субподряд")
ks = SUB_VAT / sum(sub_by.values(), D("0"))
sub_by = {k: v*ks for k, v in sub_by.items()}

FOT_M = D("14000000")
fot = {k: FOT_M for k in MONTHS if (2026,12) <= k <= (2027,11)}
mat = {(2027,2): D("45000000"), (2027,3): D("45000000")}
tech = {k: D("9000000") for k in MONTHS if (2026,12) <= k <= (2027,11)}
oth = {k: D("6500000") for k in MONTHS if (2026,12) <= k <= (2027,11)}
nds_pay = Q2(PRICE_VAT/NDS*NDS_RATE) - Q2(SUB_VAT/NDS*NDS_RATE) - Q2(D("90000000")/NDS*NDS_RATE)
tax = {}
for kk in pay_by:
    if pay_by[kk] > 0:
        tax[kk] = nds_pay * (pay_by[kk]/PRICE_VAT)

r = 5
r = section(ws2, r, "1. ПОСТУПЛЕНИЯ ОТ ЗАКАЗЧИКА (с НДС)", GRN)
r = header(ws2, r)
r, _ = line(ws2, r, "Аванс 30 % (декабрь 2026)", "заказчик", {(2026,12): AVANS}, fill=YEL, bold=True)
r, _ = line(ws2, r, "Оплата по актам КС-2 (лаг 2 мес)", "заказчик", pay_by, bold=True)
r, _ = line(ws2, r, "Зачёт аванса (уменьшение)", "", zach, font=Font(size=9, color="B01F1F"), bold=True)
r, tn = line(ws2, r, "ЧИСТЫЕ ПОСТУПЛЕНИЯ", "", net, fill=GRN2, bold=True)

r += 1
r = section(ws2, r, "2. РАСХОДЫ (с НДС)", RED)
r = header(ws2, r)
zs = {k: v for k, v in sub_by.items() if True}
r, ts = line(ws2, r, "Субподряд: зимник + ГНБ (по актам +1 мес)", "субподряд", sub_by, bold=True)
r, tf = line(ws2, r, "Зарплата + налоги на ФОТ (131 чел)", "Игорь", fot, bold=True)
r, tm = line(ws2, r, "Материалы: кабель 160 км, муфты, КИП", "Игорь", mat, bold=True)
r, tt = line(ws2, r, "ГСМ, ремонт, содержание техники", "Игорь", tech, bold=True)
r, to = line(ws2, r, "Лагерь, питание, охрана, связь, ИД", "Игорь", oth, bold=True)
r, tx = line(ws2, r, "НДС к уплате и налоги", "", tax, bold=True)
exp = {}
for d in (sub_by, fot, mat, tech, oth, tax):
    for kk, v in d.items(): exp[kk] = exp.get(kk, D("0")) + v
r, te = line(ws2, r, "ИТОГО РАСХОДЫ", "", exp, fill=ORG2, bold=True)

r += 1
r = section(ws2, r, "3. ДЕНЕЖНЫЙ ПОТОК", BLUE)
r = header(ws2, r)
flow = {}
for kk in set(list(net) + list(exp)):
    flow[kk] = net.get(kk, D("0")) - exp.get(kk, D("0"))
r, tfl = line(ws2, r, "Чистый поток за месяц", "", flow, bold=True)
cum = {}; run = D("0")
for (y, m) in MONTHS:
    run += flow.get((y, m), D("0"))
    cum[(y, m)] = run
r, tcum = line(ws2, r, "Остаток нарастающим итогом", "", cum, fill=BLU2, bold=True)
# в колонке ИТОГО для остатка показываем КОНЕЧНЫЙ остаток, а не сумму
_final_cum = cum[MONTHS[-1]]
_c = ws2.cell(row=r-1, column=4+len(MONTHS), value=float(_final_cum/M))
_c.number_format = "#,##0.0"; _c.font = B_F; _c.alignment = RIGHT
_c.fill = PatternFill("solid", fgColor=BLU2); tcum = _final_cum

active_m = [k for k in MONTHS if net.get(k) or exp.get(k)]
mn = min(((k, cum[k]) for k in active_m), key=lambda x: x[1])
mx = max(((k, cum[k]) for k in active_m), key=lambda x: x[1])

r += 2
ws2.cell(row=r, column=2, value="ДОПУЩЕНИЯ И ТОЧКИ РИСКА").font = B_F
r += 1
notes = [
    ("Цена", f"{PRICE_VAT/M:,.0f} млн с НДС / {PRICE_NO/M:,.0f} млн без НДС"),
    ("Аванс", f"{AVANS/M:,.0f} млн (30 %) в декабре 2026, зачитывается в 2027"),
    ("Оплата по актам", "лаг 2 месяца: работы в феврале → деньги в апреле"),
    ("Субподрядчикам", "890 млн с НДС, расчёт через 1 месяц после их актов"),
    ("Зарплата", "14 млн в месяц, 131 человек, декабрь 2026 – ноябрь 2027"),
    ("Кабель", "90 млн единовременно в феврале-марте 2027 — главный кассовый разрыв"),
    ("НДС к уплате", f"{nds_pay/M:,.1f} млн (выручка минус вычеты по субподряду и материалам)"),
    ("МИНИМУМ остатка", f"{mn[1]/M:,.1f} млн в {mn[0][0]}-{mn[0][1]:02d} — нужен запас или кредит"),
    ("МАКСИМУМ остатка", f"{mx[1]/M:,.1f} млн в {mx[0][0]}-{mx[0][1]:02d}"),
    ("Итог проекта", f"{tcum/M:,.1f} млн накопленным итогом"),
]
for lbl, txt in notes:
    ws2.cell(row=r, column=2, value=lbl).font = Font(size=9, bold=True)
    ws2.cell(row=r, column=3, value=txt).font = Font(size=9)
    ws2.merge_cells(start_row=r, start_column=3, end_row=r, end_column=10)
    r += 1

ws2.freeze_panes = "D6"

# ---- настройки печати: альбомная, по ширине страницы
for wss in (ws, ws2):
    wss.page_setup.orientation = "landscape"
    wss.page_setup.paperSize = 8      # A3
    wss.page_setup.fitToWidth = 1
    wss.page_setup.fitToHeight = 0
    wss.sheet_properties.pageSetUpPr.fitToPage = True
    wss.print_options.horizontalCentered = True
    wss.page_margins.left = 0.3
    wss.page_margins.right = 0.3
    wss.page_margins.top = 0.4
    wss.page_margins.bottom = 0.4

ws.print_title_rows = f"{HDR}:{HDR}"
wb.save(OUT)
print("=" * 90)
print("ГОТОВО")
print("=" * 90)
print(f"Поступления:     {tn/M:>10,.1f} млн")
print(f"Расходы:         {te/M:>10,.1f} млн")
print(f"Чистый поток:    {tfl/M:>10,.1f} млн")
print(f"Минимум остатка: {mn[1]/M:>10,.1f} млн ({mn[0][0]}-{mn[0][1]:02d})")
print(f"Максимум:        {mx[1]/M:>10,.1f} млн ({mx[0][0]}-{mx[0][1]:02d})")
print(f"\nсохранено: {OUT}")
