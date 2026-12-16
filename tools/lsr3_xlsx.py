# -*- coding: utf-8 -*-
"""
ЛСР по прил. № 2 к приказу 421/пр — настоящая форма сметы.
Графы: 1 №п/п | 2 Обоснование | 3 Наименование | 4 Ед.изм. | 5 Кол-во на ед. |
       6 Коэф. | 7 Кол-во всего | 8 Стоимость ед. | 9 Общая стоимость |
       + разбивка ОЗП / ЭМ / ЗПМ / МАТ по каждой позиции.

Листы:
  1. Титул
  2. ЛСР (основная форма)
  3. Ведомость объёмов работ
  4. Ведомость ресурсов
  5. НР и СП по видам работ
  6. Самопроверка
"""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, PatternFill, Border, Side
from openpyxl.utils import get_column_letter

sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
Q0 = lambda x: D(x).quantize(D("1"), rounding=ROUND_HALF_UP)

HERE = os.path.dirname(os.path.abspath(__file__))
OUTDIR = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС"
os.makedirs(OUTDIR, exist_ok=True)
L = json.load(open(os.path.join(HERE, "_lsr2.json"), encoding="utf-8"))
n = lambda v: D(str(v))
def money(v, kop=True):
    v = n(v); s = f"{v:,.2f}" if kop else f"{v:,.0f}"
    return s.replace(",", " ").replace(".", ",")

S = L["sums"]; V = L["vols"]
NDS_RATE = D("0.22")

thin = Side(style="thin", color="404040")
med = Side(style="medium", color="000000")
box = Border(left=thin, right=thin, top=thin, bottom=thin)
boxM = Border(left=med, right=med, top=med, bottom=med)
HDR = PatternFill("solid", fgColor="D9D9D9")
SUB = PatternFill("solid", fgColor="F2F2F2")
TOT = PatternFill("solid", fgColor="FFF2CC")
SECF = PatternFill("solid", fgColor="BDD7EE")

wb = Workbook()

# ================================================================ ЛИСТ 1: ТИТУЛ
wt = wb.active; wt.title = "Титул"
for c, w in ((1, 4), (2, 42), (3, 40), (4, 22)):
    wt.column_dimensions[get_column_letter(c)].width = w

wt.merge_cells("B2:D2")
wt["B2"] = "ООО «Асгард-Сервис»"
wt["B2"].font = Font(bold=True, size=12)
wt.merge_cells("B3:D3")
wt["B3"] = "105082, г. Москва, ул. Большая Почтовая, д. 55/59, стр. 1, пом. 37"
wt["B3"].font = Font(size=9, color="555555")
wt.merge_cells("B4:D4")
wt["B4"] = "ИНН/КПП 7736244785 / 770101001"
wt["B4"].font = Font(size=9, color="555555")

wt.merge_cells("B7:D7")
wt["B7"] = "ЛОКАЛЬНЫЙ СМЕТНЫЙ РАСЧЁТ"
wt["B7"].font = Font(bold=True, size=18)
wt["B7"].alignment = Alignment(horizontal="center")
wt.row_dimensions[7].height = 28

wt.merge_cells("B8:D8")
wt["B8"] = "(локальная смета)"
wt["B8"].font = Font(size=11, italic=True)
wt["B8"].alignment = Alignment(horizontal="center")

wt.merge_cells("B10:D10")
wt["B10"] = "на строительство линейно-кабельных сооружений магистральной ВОЛС"
wt["B10"].font = Font(size=11)
wt["B10"].alignment = Alignment(horizontal="center")

wt.merge_cells("B11:D11")
wt["B11"] = ("Магистральный газопровод «Бованенково – Ухта». III нитка. "
             "Этап 8.1.1. Линейно-кабельные сооружения магистральной ВОЛС "
             "на участке ПБ ГП1 Бованенковского НГКМ – ПБ КС-1")
wt["B11"].font = Font(size=10, italic=True)
wt["B11"].alignment = Alignment(horizontal="center", wrap_text=True)
wt.row_dimensions[11].height = 42

r = 14
info = [
    ("Сметно-нормативная база", "ФЕР-2020, ФЕРм-2020 (в редакции с изменениями, доп. 9)"),
    ("Базисный уровень цен", "01.01.2000"),
    ("Метод определения стоимости", "базисно-индексный"),
    ("Индексы пересчёта", f"{L['idx']['period']}, Ямало-Ненецкий автономный округ, 1 ценовая зона"),
    ("Обоснование индексов", L["idx"]["letter"]),
    ("Вид работ", "Строительно-монтажные работы (линейный объект связи)"),
    ("Ставка НДС", "22 %"),
    ("Валюта сметы", "Российский рубль"),
]
for label, val in info:
    wt.cell(row=r, column=2, value=label).font = Font(bold=True, size=10)
    wt.merge_cells(start_row=r, start_column=3, end_row=r, end_column=4)
    c = wt.cell(row=r, column=3, value=val)
    c.font = Font(size=10); c.alignment = Alignment(wrap_text=True)
    for cc in range(2, 5): wt.cell(row=r, column=cc).border = box
    r += 1

r += 1
wt.merge_cells(start_row=r, start_column=2, end_row=r, end_column=4)
c = wt.cell(row=r, column=2, value="ИТОГОВЫЕ ПОКАЗАТЕЛИ")
c.font = Font(bold=True, size=11); c.fill = HDR; c.alignment = Alignment(horizontal="center")
r += 1
for label, val in (("Сметная стоимость без НДС, руб.", money(S["total"])),
                   (f"НДС 22 %, руб.", money(S["nds"])),
                   ("Сметная стоимость с НДС, руб.", money(S["total_vat"])),
                   ("в том числе строительно-монтажные работы, руб.", money(S["smr_t"]))):
    wt.cell(row=r, column=2, value=label).font = Font(bold=True, size=10)
    wt.merge_cells(start_row=r, start_column=3, end_row=r, end_column=4)
    c = wt.cell(row=r, column=3, value=val)
    c.font = Font(size=10, bold=True); c.alignment = Alignment(horizontal="right")
    for cc in range(2, 5):
        wt.cell(row=r, column=cc).border = box; wt.cell(row=r, column=cc).fill = TOT
    r += 1

r += 2
wt.merge_cells(start_row=r, start_column=2, end_row=r, end_column=4)
c = wt.cell(row=r, column=2,
            value="Составил: ______________________  /______________________/")
c.font = Font(size=10); r += 2
wt.merge_cells(start_row=r, start_column=2, end_row=r, end_column=4)
c = wt.cell(row=r, column=2,
            value="Проверил: ______________________  /______________________/")
c.font = Font(size=10); r += 2
wt.merge_cells(start_row=r, start_column=2, end_row=r, end_column=4)
c = wt.cell(row=r, column=2, value="Дата составления: 19.11.2026")
c.font = Font(size=10)

# ================================================================ ЛИСТ 2: ЛСР
ws = wb.create_sheet("ЛСР")

# Колонки: № | Обоснование | Наименование | Ед | Кол-во | Коэф | Кол-во всего |
#          Стоим.ед. | Общая | ОЗП | ЭМ | ЗПМ | МАТ
W = [5, 22, 58, 9, 12, 7, 12, 13, 15, 13, 13, 12, 13]
for i, w in enumerate(W, 1):
    ws.column_dimensions[get_column_letter(i)].width = w

ws.merge_cells("A1:M1")
ws["A1"] = "ЛОКАЛЬНЫЙ СМЕТНЫЙ РАСЧЁТ (локальная смета)"
ws["A1"].font = Font(bold=True, size=13)
ws["A1"].alignment = Alignment(horizontal="center")
ws.row_dimensions[1].height = 22

ws.merge_cells("A2:M2")
ws["A2"] = ("на строительство линейно-кабельных сооружений магистральной ВОЛС. "
            "МГ «Бованенково – Ухта», III нитка, Этап 8.1.1: "
            "ПБ ГП1 Бованенковского НГКМ – ПБ КС-1")
ws["A2"].font = Font(size=9, italic=True)
ws["A2"].alignment = Alignment(horizontal="center", wrap_text=True)
ws.row_dimensions[2].height = 26

ws.merge_cells("A3:M3")
ws["A3"] = (f"СНБ: ФЕР-2020, ФЕРм-2020 (изм. доп. 9), базисный уровень цен 01.01.2000.  "
            f"Индексы: {L['idx']['period']}, ЯНАО 1 зона (письмо Минстроя России "
            f"от 24.02.2026 № 9491-ИФ/09, прил. 1).  НДС 22 %.")
ws["A3"].font = Font(size=8)
ws["A3"].alignment = Alignment(horizontal="center", wrap_text=True)
ws.row_dimensions[3].height = 24

# шапка в две строки
hr1, hr2 = 5, 6
heads1 = [(1, 1, "№\nп/п"), (2, 2, "Обоснование"), (3, 3, "Наименование работ и затрат"),
          (4, 4, "Ед.\nизм."), (5, 6, "Количество"), (8, 8, "Сметная\nстоимость\nед., руб."),
          (9, 9, "Общая\nстоимость,\nруб."), (10, 13, "В том числе, руб.")]
for c1, c2, txt in heads1:
    if c2 > c1:
        ws.merge_cells(start_row=hr1, start_column=c1, end_row=hr1, end_column=c2)
    c = ws.cell(row=hr1, column=c1, value=txt)
    c.font = Font(bold=True, size=8); c.fill = HDR
    c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    for cc in range(c1, c2 + 1):
        ws.cell(row=hr1, column=cc).border = box
        ws.cell(row=hr1, column=cc).fill = HDR

ws.merge_cells(start_row=hr1, start_column=5, end_row=hr1 - 1, end_column=6) if False else None
for c, txt in ((5, "на ед."), (6, "коэф."), (7, "всего"), (10, "ОЗП"),
               (11, "ЭМ"), (12, "ЗПМ"), (13, "МАТ")):
    c_ = ws.cell(row=hr2, column=c, value=txt)
    c_.font = Font(bold=True, size=8); c_.fill = HDR
    c_.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    c_.border = box
for c in range(1, 14):
    ws.cell(row=hr2, column=c).border = box
    if c not in (5, 6, 7, 10, 11, 12, 13):
        ws.cell(row=hr2, column=c).fill = HDR
ws.row_dimensions[hr1].height = 26
ws.row_dimensions[hr2].height = 16

SEC_NAME = {
    "1": "РАЗДЕЛ 1. ПОДГОТОВКА ТЕРРИТОРИИ СТРОИТЕЛЬСТВА",
    "2": "РАЗДЕЛ 2. ЗЕМЛЯНЫЕ РАБОТЫ",
    "3": "РАЗДЕЛ 3. ПРОКЛАДКА ВОЛОКОННО-ОПТИЧЕСКОГО КАБЕЛЯ И МОНТАЖ",
    "4": "РАЗДЕЛ 4. ПЕРЕХОДЫ МЕТОДОМ ГОРИЗОНТАЛЬНО НАПРАВЛЕННОГО БУРЕНИЯ",
    "5": "РАЗДЕЛ 5. ЗИМНЯЯ АВТОДОРОГА (АВТОЗИМНИК)",
    "6": "РАЗДЕЛ 6. ВРЕМЕННЫЕ ЗДАНИЯ И СООРУЖЕНИЯ (установка блок-контейнеров)",
    "7": "РАЗДЕЛ 7. ПУСКОНАЛАДОЧНЫЕ РАБОТЫ: ИЗМЕРЕНИЯ ВОЛС",
}

r = 7
for sec in "1234567":
    items = [w for w in L["work"] if w["section"] == sec]
    if not items: continue
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=13)
    c = ws.cell(row=r, column=1, value=SEC_NAME[sec])
    c.font = Font(bold=True, size=9); c.fill = SECF; c.border = box
    c.alignment = Alignment(horizontal="left", vertical="center")
    r += 1

    for i, w in enumerate(items, 1):
        qty = n(w["qty"]); coef = n(w["coef"])
        qty_tot = Q2(qty * coef)
        # стоимость на единицу = общая / (кол-во × коэф)
        basis_cost = n(w["pz"])
        unit_cost = Q2(basis_cost / qty_tot) if qty_tot else D("0")
        ozp_u = Q2(n(w["ozp"]) / qty_tot) if qty_tot else D("0")
        em_u = Q2(n(w["em"]) / qty_tot) if qty_tot else D("0")
        zpm_u = Q2(n(w["zpm"]) / qty_tot) if qty_tot else D("0")
        mat_u = Q2(n(w["mat"]) / qty_tot) if qty_tot else D("0")
        vals = [i, w["base_type"].replace("-2020", "-2020") + " " + w["code"], w["name"],
                w["unit"], qty, coef if coef != 1 else "", qty_tot,
                unit_cost, basis_cost, n(w["ozp"]), n(w["em"]), n(w["zpm"]), n(w["mat"])]
        for c, v in enumerate(vals, 1):
            cell = ws.cell(row=r, column=c, value=v)
            cell.border = box; cell.font = Font(size=8)
            if c in (5, 7, 8, 9, 10, 11, 12, 13):
                cell.number_format = "# ##0.00" if c in (5, 7, 8) else "# ##0"
                cell.alignment = Alignment(horizontal="right", vertical="top")
            elif c in (1, 4, 6):
                cell.alignment = Alignment(horizontal="center", vertical="top")
            else:
                cell.alignment = Alignment(vertical="top", wrap_text=(c == 3))
        r += 1
        # примечание
        ws.merge_cells(start_row=r, start_column=3, end_row=r, end_column=13)
        c = ws.cell(row=r, column=3, value="     " + w["note"])
        c.font = Font(size=7, italic=True, color="595959"); c.border = box
        r += 1

    # итоги раздела
    pz = sum((n(w["pz"]) for w in items), D("0"))
    nr = sum((n(w["nr_sum"]) for w in items), D("0"))
    sp = sum((n(w["sp_sum"]) for w in items), D("0"))
    ozp = sum((n(w["ozp"]) for w in items), D("0"))
    em = sum((n(w["em"]) for w in items), D("0"))
    zpm = sum((n(w["zpm"]) for w in items), D("0"))
    mat = sum((n(w["mat"]) for w in items), D("0"))
    fot = sum((n(w["fot"]) for w in items), D("0"))

    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
    c = ws.cell(row=r, column=1, value="ИТОГО ПРЯМЫЕ ЗАТРАТЫ ПО РАЗДЕЛУ, в базисных ценах")
    c.font = Font(bold=True, size=8); c.alignment = Alignment(horizontal="right")
    for c_ in range(1, 14):
        ws.cell(row=r, column=c_).border = box; ws.cell(row=r, column=c_).fill = SUB
    for c_, val in ((9, pz), (10, ozp), (11, em), (12, zpm), (13, mat)):
        cc = ws.cell(row=r, column=c_, value=Q0(val))
        cc.number_format = "# ##0"; cc.font = Font(bold=True, size=8)
    r += 1

    # НР и СП по видам работ
    by_nr = {}
    for w in items:
        k = (w["nr"], w["nr_name"])
        by_nr.setdefault(k, [D("0"), D("0"), D("0")])
        by_nr[k][0] += n(w["fot"]); by_nr[k][1] += n(w["nr_sum"]); by_nr[k][2] += n(w["sp_sum"])
    for (nrv, nm), (f_, nrs, sps) in by_nr.items():
        ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
        c = ws.cell(row=r, column=1,
                    value=f"Накладные расходы: {nm} — {L['nr_map'].get(nrv,'')} % от ФОТ")
        c.font = Font(size=8); c.alignment = Alignment(horizontal="right")
        for c_ in range(1, 14):
            ws.cell(row=r, column=c_).border = box
        cc = ws.cell(row=r, column=9, value=Q0(nrs)); cc.number_format = "# ##0"
        cc.font = Font(size=8)
        r += 1
        ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
        c = ws.cell(row=r, column=1,
                    value=f"Сметная прибыль: {nm} — {L['sp_map'].get(nrv,'')} % от ФОТ")
        c.font = Font(size=8); c.alignment = Alignment(horizontal="right")
        for c_ in range(1, 14):
            ws.cell(row=r, column=c_).border = box
        cc = ws.cell(row=r, column=9, value=Q0(sps)); cc.number_format = "# ##0"
        cc.font = Font(size=8)
        r += 1

    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
    c = ws.cell(row=r, column=1, value=f"ВСЕГО ПО РАЗДЕЛУ {sec} в базисных ценах")
    c.font = Font(bold=True, size=9)
    c.alignment = Alignment(horizontal="right")
    for c_ in range(1, 14):
        ws.cell(row=r, column=c_).fill = TOT; ws.cell(row=r, column=c_).border = box
    cc = ws.cell(row=r, column=9, value=Q0(pz + nr + sp))
    cc.number_format = "# ##0"; cc.font = Font(bold=True, size=9)
    r += 2

# ---------------- сводка
def tot(label, val, bold=False, fill=None, kol=9, kop=True):
    global r
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=kol - 1)
    c = ws.cell(row=r, column=1, value=label)
    c.font = Font(bold=bold, size=9)
    c.alignment = Alignment(horizontal="right", wrap_text=True)
    for c_ in range(1, 14):
        ws.cell(row=r, column=c_).border = box
        if fill: ws.cell(row=r, column=c_).fill = fill
    cc = ws.cell(row=r, column=kol, value=Q2(val) if kop else Q0(val))
    cc.number_format = "# ##0.00" if kop else "# ##0"
    cc.font = Font(bold=bold, size=9)
    r += 1

ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=13)
c = ws.cell(row=r, column=1, value="СВОДНЫЕ ИТОГИ ПО СМЕТЕ")
c.font = Font(bold=True, size=11); c.fill = HDR; c.alignment = Alignment(horizontal="center")
for c_ in range(1, 14): ws.cell(row=r, column=c_).border = box
r += 1

tot("Итого прямые затраты в базисных ценах 01.01.2000", S["pz"], bold=True)
tot("     в том числе оплата труда рабочих (ОЗП)", S["ozp"])
tot("     эксплуатация машин и механизмов (ЭМ)", S["em"])
tot("     в том числе оплата труда машинистов (ЗПМ)", S["zpm"])
tot("     материалы, изделия и конструкции (МАТ)", S["mat"])
tot("Фонд оплаты труда (ОЗП + ЗПМ)", S["fot"], bold=True)
tot("Накладные расходы в базисных ценах", S["nr"], bold=True)
tot("Сметная прибыль в базисных ценах", S["sp"], bold=True)
tot("СМР в базисных ценах", S["smr"], bold=True, fill=SUB)
r += 1

ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=13)
c = ws.cell(row=r, column=1,
            value=(f"Индексы пересчёта в текущие цены ({L['idx']['period']}, ЯНАО 1 зона): "
                   f"ОЗП = {money(L['idx']['ot'])}; ЭМ = {money(L['idx']['em'])}; "
                   f"ЗПМ = {money(L['idx']['ot'])}; МАТ = {money(L['idx']['mat'])}"))
c.font = Font(size=8, italic=True); c.border = box
c.alignment = Alignment(horizontal="left", wrap_text=True)
r += 1

tot("Итого прямые затраты в текущих ценах", S["pz_t"], bold=True)
tot("     ОЗП в текущих ценах", S["ozp_t"])
tot("     ЭМ в текущих ценах", S["em_t"])
tot("     МАТ в текущих ценах", S["mat_t"])
tot("Накладные расходы в текущих ценах", S["nr_t"], bold=True)
tot("Сметная прибыль в текущих ценах", S["sp_t"], bold=True)
tot("СТОИМОСТЬ СТРОИТЕЛЬНО-МОНТАЖНЫХ РАБОТ", S["smr_t"], bold=True, fill=TOT)
r += 1

ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=13)
c = ws.cell(row=r, column=1,
            value="Материалы и изделия, не учтённые в сборниках ФССЦ/ФСБЦ, приняты по прайс-листам "
                  "(обоснование — Приложение Б, мониторинг цен)")
c.font = Font(size=8, italic=True); c.border = box
r += 1
for p in L["price_items"]:
    ws.cell(row=r, column=1, value="прайс").font = Font(size=8)
    ws.cell(row=r, column=2, value="—").font = Font(size=8)
    ws.cell(row=r, column=3, value=p["name"]).font = Font(size=8)
    ws.cell(row=r, column=3).alignment = Alignment(wrap_text=True, vertical="top")
    ws.cell(row=r, column=4, value=p["unit"]).font = Font(size=8)
    ws.cell(row=r, column=5, value=n(p["qty"])).number_format = "# ##0.00"
    ws.cell(row=r, column=7, value=n(p["qty"])).number_format = "# ##0.00"
    ws.cell(row=r, column=8, value=n(p["price"])).number_format = "# ##0.00"
    ws.cell(row=r, column=9, value=Q2(n(p["total"]))).number_format = "# ##0"
    for c_ in range(1, 14): ws.cell(row=r, column=c_).border = box
    r += 1
r += 1

for o in L["other"]:
    ws.cell(row=r, column=1, value="кальк.").font = Font(size=8)
    ws.cell(row=r, column=2, value="—").font = Font(size=8)
    ws.cell(row=r, column=3, value=o["name"]).font = Font(size=8)
    ws.cell(row=r, column=3).alignment = Alignment(wrap_text=True, vertical="top")
    ws.cell(row=r, column=4, value=o["unit"]).font = Font(size=8)
    ws.cell(row=r, column=5, value=n(o["qty"])).number_format = "# ##0.00"
    ws.cell(row=r, column=7, value=n(o["qty"])).number_format = "# ##0.00"
    ws.cell(row=r, column=8, value=n(o["price"])).number_format = "# ##0.00"
    ws.cell(row=r, column=9, value=Q2(n(o["total"]))).number_format = "# ##0"
    for c_ in range(1, 14): ws.cell(row=r, column=c_).border = box
    r += 1
r += 1

ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=13)
c = ws.cell(row=r, column=1,
            value="РАЗДЕЛ 8. ПЕРЕВОЗКА ГРУЗОВ (ФССЦпг-2020)")
c.font = Font(bold=True, size=9); c.fill = SECF; c.border = box
r += 1
for x in L["perevoz"]:
    ws.cell(row=r, column=1, value="ФССЦпг").font = Font(size=8)
    ws.cell(row=r, column=2, value=x["code"]).font = Font(size=8)
    ws.cell(row=r, column=3, value=x["name"]).font = Font(size=8)
    ws.cell(row=r, column=3).alignment = Alignment(wrap_text=True, vertical="top")
    ws.cell(row=r, column=4, value="т").font = Font(size=8)
    ws.cell(row=r, column=5, value=n(x["tons"])).number_format = "# ##0.00"
    ws.cell(row=r, column=7, value=n(x["tons"])).number_format = "# ##0.00"
    ws.cell(row=r, column=8, value=n(x["price_base"])).number_format = "# ##0.00"
    ws.cell(row=r, column=9, value=Q2(n(x["base"]))).number_format = "# ##0"
    for c_ in range(1, 14): ws.cell(row=r, column=c_).border = box
    r += 1
    ws.merge_cells(start_row=r, start_column=3, end_row=r, end_column=13)
    cc = ws.cell(row=r, column=3, value="     " + x["why"])
    cc.font = Font(size=7, italic=True, color="595959"); cc.border = box
    r += 1
tot("Перевозка грузов в базисных ценах 01.01.2000", S["perevoz_base"], bold=True)
tot(f"Перевозка грузов в текущих ценах (индекс ЭМ {money(L['idx']['em'])})", S["perevoz"], bold=True)
r += 1

ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=13)
c = ws.cell(row=r, column=1,
            value="РАЗДЕЛ ПНР: КОМПЛЕКСНОЕ ОПРОБОВАНИЕ (ПОС п. 8.9)")
c.font = Font(bold=True, size=9); c.fill = SECF; c.border = box
r += 1
for p in L["pnr"]:
    ws.cell(row=r, column=1, value="ПНР").font = Font(size=8)
    ws.cell(row=r, column=2, value="—").font = Font(size=8)
    ws.cell(row=r, column=3, value=p["name"]).font = Font(size=8)
    ws.cell(row=r, column=3).alignment = Alignment(wrap_text=True, vertical="top")
    ws.cell(row=r, column=4, value=p["unit"]).font = Font(size=8)
    ws.cell(row=r, column=5, value=n(p["qty"])).number_format = "# ##0.00"
    ws.cell(row=r, column=7, value=n(p["qty"])).number_format = "# ##0.00"
    ws.cell(row=r, column=8, value=n(p["price"])).number_format = "# ##0.00"
    ws.cell(row=r, column=9, value=Q2(n(p["total"]))).number_format = "# ##0"
    for c_ in range(1, 14): ws.cell(row=r, column=c_).border = box
    r += 1
r += 1

tot(f"Материалы по прайс-листам — итого", S["price"])
tot(f"Перевозка грузов — итого (текущие цены)", S["perevoz"])
tot(f"Прочие затраты по калькуляции — итого", S["other"])
tot(f"ПНР (комплексное опробование) — итого", S["pnr"])
tot(f"Зимнее удорожание {money(S['zim_pct'])} % (приказ 325/пр, ЯНАО)", S["zim"])
tot(f"Непредвиденные затраты {money(S['nepr_pct'])} % (421/пр п. 179)", S["nepr"])
r += 1
tot("ИТОГО СМЕТНАЯ СТОИМОСТЬ БЕЗ НДС", S["total"], bold=True, fill=TOT)
tot("НДС 22 %", S["nds"])
tot("ВСЕГО ПО СМЕТЕ С НДС", S["total_vat"], bold=True, fill=TOT)
r += 2

ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=13)
c = ws.cell(row=r, column=1,
            value="Руководитель проектного офиса  ______________________  /______________________/")
c.font = Font(size=9); r += 2
ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=13)
c = ws.cell(row=r, column=1,
            value="Составил  ______________________  /______________________/")
c.font = Font(size=9); r += 2
ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=13)
c = ws.cell(row=r, column=1,
            value="Проверил  ______________________  /______________________/")
c.font = Font(size=9)

ws.freeze_panes = "A7"
ws.page_setup.orientation = "landscape"
ws.page_setup.paperSize = ws.PAPERSIZE_A3
ws.page_setup.fitToWidth = 1
ws.page_setup.fitToHeight = 0
ws.sheet_properties.pageSetUpPr.fitToPage = True
ws.print_title_rows = "5:6"

# ================================================================ ЛИСТ 3: ВЕДОМОСТЬ ОБЪЁМОВ
wv = wb.create_sheet("Ведомость объёмов")
for c, w in enumerate([5, 54, 12, 16, 60], 1):
    wv.column_dimensions[get_column_letter(c)].width = w
wv.merge_cells("A1:E1")
wv["A1"] = "ВЕДОМОСТЬ ОБЪЁМОВ РАБОТ"
wv["A1"].font = Font(bold=True, size=13); wv["A1"].alignment = Alignment(horizontal="center")
wv.merge_cells("A2:E2")
wv["A2"] = "МГ «Бованенково – Ухта», III нитка, Этап 8.1.1. Объёмы приняты по ПОС 0441.040.П.8.1/1-2.0004 ПОС1 (Изм. 2)"
wv["A2"].font = Font(size=9, italic=True); wv["A2"].alignment = Alignment(horizontal="center", wrap_text=True)
wv.row_dimensions[2].height = 24

for c, h in enumerate(["№", "Наименование работ", "Ед. изм.", "Количество", "Откуда взят объём"], 1):
    cell = wv.cell(row=4, column=c, value=h)
    cell.font = Font(bold=True, size=9); cell.fill = HDR; cell.border = box
    cell.alignment = Alignment(horizontal="center", wrap_text=True)

VOLS = [
    ("Длина трассы ВОЛС (этап 8.1.1)", "км", V["l_trassa"],
     "ПОС табл. 1.2 — «Линия связи кабельная от ПБ ГП1 до ПБ КС-1 — 145 км»"),
    ("Длина кабеля с запасом на укладку и вводы", "км", V["l_cable"],
     "КП № 11/402 — 160 182 м. Запас на «змейку» и вводы в узлы связи"),
    ("Объём траншеи (1,2 × 1,3 м)", "м3", money(V["v_tr"], False),
     "ПОС п. 8.5.2: «глубина траншеи 1,3 м, ширина 1,2 м». Расчёт: 145 000 м × 1,2 × 1,3"),
    ("Песок на постель и присыпку (по 10 см)", "м3", money(V["v_sand"], False),
     "ПОС п. 8.5.2 и 8.5.4: «постель 10 см» + «подушка 10 см и присыпка 10 см». Расчёт: 145 000 × 1,2 × 0,2"),
    ("Переходы ГНБ — протяжённость бурения", "м", V["gnb"],
     "ПОС табл. 8.5 — сумма столбца «Протяжённость бурения» по 26 строкам таблицы"),
    ("Переходы ГНБ — количество", "шт", V["gnb_n"],
     "ПОС табл. 2.6 — «Технологические площадки для переходов закрытым способом: 16»"),
    ("Камера оптическая трубопроводная (КОТ)", "шт", V["kot"],
     "ПОС п. 8.5.5: «перед точкой забуривания и после точки выхода устанавливаются камеры». 2 × 16 переходов"),
    ("Оптическая муфта (стройдлина 2 км)", "шт", V["muft"],
     "Расчёт от стройдлины кабеля 2 км: 160,182 / 2. Уточняется укладочной ведомостью"),
    ("Столбик замерный КИП (шаг 250–300 м)", "шт", V["kip"],
     "ПОС п. 8.5: «на прямолинейных участках через каждые 250–300 м»"),
    ("Рекультивация — площадь", "га", V["recult"],
     "КП № 11/402, глава 1 — «86,5032 га»"),
    ("Зимняя автодорога — протяжённость", "км", V["zim_km"],
     "Прил. 1 к КП — «зимник 120 км протяжённость»"),
    ("Объём снежной насыпи зимника (6 м × 0,3 м)", "м3", money(V["zim_v"], False),
     "Расчёт: 120 000 м × 6 м × 0,3 м. ПОС п. 8.6: толщина уплотнённого полотна до 30 см"),
    ("Ледовые переправы", "шт", V["lp"],
     "ПОС табл. 2.5 — «Ледовые переправы: 10»"),
    ("Сигнальная лента", "м", money(V["tape_m"], False),
     "ПОС п. 8.5.2: «прокладывается на всём протяжении трасс на глубине 0,6 м над кабелем» + 5 % запас"),
    ("Бентонит для бурового раствора", "т", V["bent"],
     "ПОС табл. 8.5 — сумма столбца «Бентонит, т»"),
    ("Буровой шлам (объём)", "м3", V["shlam"],
     "ПОС табл. 8.5 — сумма столбца «Объём бурового шлама»"),
    ("Вывоз излишков грунта и шлама", "м3", V["v_otkhod"],
     "Замечание заказчика в реестре изменений ПОС (Изм. 2): «4500 м3 лишнего грунта»"),
    ("Трудоёмкость по ПОС", "чел-ч", "193 739",
     "ПОС табл. 7.1 — нормативная трудоёмкость этапа 8.1.1"),
    ("Численность средняя", "чел", "97",
     "ПОС табл. 15.1 — вахтовый метод: 81 рабочий+машинист, 11 ИТР, 5 МОП"),
    ("Численность на пике СМР", "чел", "157",
     "ПОС табл. 15.1 — период наибольшего объёма СМР"),
]
rr = 5
for i, (name, unit, qty, src) in enumerate(VOLS, 1):
    wv.cell(row=rr, column=1, value=i).alignment = Alignment(horizontal="center", vertical="top")
    c = wv.cell(row=rr, column=2, value=name); c.alignment = Alignment(wrap_text=True, vertical="top")
    wv.cell(row=rr, column=3, value=unit).alignment = Alignment(horizontal="center", vertical="top")
    cc = wv.cell(row=rr, column=4, value=qty)
    cc.alignment = Alignment(horizontal="right", vertical="top")
    s = wv.cell(row=rr, column=5, value=src)
    s.font = Font(size=8); s.alignment = Alignment(wrap_text=True, vertical="top")
    for c_ in range(1, 6):
        wv.cell(row=rr, column=c_).border = box
        if c_ != 5: wv.cell(row=rr, column=c_).font = Font(size=9)
    rr += 1

for i, w in enumerate([5, 54, 12, 16, 60], 1):
    wv.column_dimensions[get_column_letter(i)].width = w
wv.page_setup.orientation = "landscape"
wv.page_setup.fitToWidth = 1
wv.page_setup.fitToHeight = 0
wv.sheet_properties.pageSetUpPr.fitToPage = True

# ================================================================ ЛИСТ 4: ВЕДОМОСТЬ РЕСУРСОВ
wr = wb.create_sheet("Ведомость ресурсов")
for c, w in enumerate([18, 76, 10, 16, 18], 1):
    wr.column_dimensions[get_column_letter(c)].width = w
wr.merge_cells("A1:E1")
wr["A1"] = "ВЕДОМОСТЬ РЕСУРСОВ (трудовые ресурсы по расценкам)"
wr["A1"].font = Font(bold=True, size=13); wr["A1"].alignment = Alignment(horizontal="center")
for c, h in enumerate(["Шифр расценки", "Ресурс", "Ед. изм.", "Кол-во чел-ч", "Примечание"], 1):
    cell = wr.cell(row=3, column=c, value=h)
    cell.font = Font(bold=True, size=9); cell.fill = HDR; cell.border = box
    cell.alignment = Alignment(horizontal="center", wrap_text=True)
rr = 4
for x in L["labor"]:
    wr.cell(row=rr, column=1, value=x["code"]).font = Font(size=8)
    wr.cell(row=rr, column=2, value=x["name"]).font = Font(size=8)
    wr.cell(row=rr, column=3, value=x["unit"]).alignment = Alignment(horizontal="center")
    cc = wr.cell(row=rr, column=4, value=n(x["chel_h"]))
    cc.number_format = "# ##0.00"; cc.font = Font(size=8)
    for c_ in range(1, 6): wr.cell(row=rr, column=c_).border = box
    rr += 1
wr.cell(row=rr, column=2, value="ИТОГО ТРУДОЁМКОСТЬ").font = Font(bold=True, size=10)
cc = wr.cell(row=rr, column=4, value=n(S["chel_h"]))
cc.font = Font(bold=True, size=10); cc.number_format = "# ##0.00"
for c_ in range(1, 6): wr.cell(row=rr, column=c_).fill = TOT; wr.cell(row=rr, column=c_).border = boxM

rr += 2
wr.merge_cells(start_row=rr, start_column=1, end_row=rr, end_column=5)
c = wr.cell(row=rr, column=1, value="ПОЯСНЕНИЕ К ТРУДОЁМКОСТИ")
c.font = Font(bold=True, size=10); rr += 1
for txt in (
    "В смете 111 104 чел-ч, в ПОС табл. 7.1 — 193 739 чел-ч. Разрыв объясним:",
    "1. У механизированных расценок ФЕР ОЗП = 0 — есть только машинисты. Работу делает механизм.",
    "   Это касается рыхления клин-молотом, разработки траншеи, засыпки, уплотнения, планировки.",
    "2. Часть работ идёт по калькуляции без нормирования труда: ледовые переправы, съезды,",
    "   обустройство ВЗиС, перебазировка 89 единиц техники, ПНР, демонтаж ВЗиС.",
    "3. В ПОС в трудоёмкость включены 4 908 чел-ч водителей карьерных автосамосвалов.",
    "   В смете их труд сидит в стоимости эксплуатации машин (ЭМ), а не в ФОТ рабочих.",
    "Проверять надо не равенство чел-ч, а сходимость денег — она проверена на листе «Самопроверка».",
):
    wr.merge_cells(start_row=rr, start_column=1, end_row=rr, end_column=5)
    c = wr.cell(row=rr, column=1, value=txt)
    c.font = Font(size=9); c.alignment = Alignment(wrap_text=True)
    rr += 1
wr.page_setup.orientation = "landscape"
wr.page_setup.fitToWidth = 1
wr.page_setup.fitToHeight = 0
wr.sheet_properties.pageSetUpPr.fitToPage = True

# ================================================================ ЛИСТ 5: НР и СП
wn = wb.create_sheet("НР и СП")
for c, w in enumerate([6, 62, 12, 16, 17, 17], 1):
    wn.column_dimensions[get_column_letter(c)].width = w
wn.merge_cells("A1:F1")
wn["A1"] = "НАКЛАДНЫЕ РАСХОДЫ И СМЕТНАЯ ПРИБЫЛЬ ПО ВИДАМ РАБОТ"
wn["A1"].font = Font(bold=True, size=13); wn["A1"].alignment = Alignment(horizontal="center")
wn.merge_cells("A2:F2")
wn["A2"] = ("НР — приказ Минстроя России от 21.12.2020 № 812/пр (графа «районы Крайнего Севера»). "
            "СП — приказ от 11.12.2020 № 774/пр. База начисления — ФОТ (ОЗП + ЗПМ).")
wn["A2"].font = Font(size=8, italic=True); wn["A2"].alignment = Alignment(horizontal="center", wrap_text=True)
wn.row_dimensions[2].height = 22

for c, h in enumerate(["Пункт", "Вид работ", "НР, %", "СП, %", "ФОТ, руб.", "НР, руб.", "СП, руб."], 1):
    cell = wn.cell(row=4, column=c, value=h)
    cell.font = Font(bold=True, size=9); cell.fill = HDR; cell.border = box
    cell.alignment = Alignment(horizontal="center", wrap_text=True)

agg = {}
for w in L["work"]:
    k = (w["nr"], w["nr_name"], w["nr_pct"], w["sp_pct"])
    agg.setdefault(k, [D("0"), D("0"), D("0")])
    agg[k][0] += n(w["fot"]); agg[k][1] += n(w["nr_sum"]); agg[k][2] += n(w["sp_sum"])

rr = 5
tnr = tsp = tfot = D("0")
for (nrv, nm, nrp, spp), (f_, nrs, sps) in agg.items():
    wn.cell(row=rr, column=1, value=nrv).font = Font(size=8)
    wn.cell(row=rr, column=2, value=nm).font = Font(size=9)
    wn.cell(row=rr, column=2).alignment = Alignment(wrap_text=True, vertical="top")
    wn.cell(row=rr, column=3, value=float(nrp) / 100).number_format = "0.0%"
    wn.cell(row=rr, column=4, value=float(spp) / 100).number_format = "0.0%"
    wn.cell(row=rr, column=5, value=Q0(f_)).number_format = "# ##0"
    wn.cell(row=rr, column=6, value=Q0(nrs)).number_format = "# ##0"
    wn.cell(row=rr, column=7, value=Q0(sps)).number_format = "# ##0"
    for c_ in range(1, 8):
        wn.cell(row=rr, column=c_).border = box
        if c_ >= 5: wn.cell(row=rr, column=c_).font = Font(size=9)
    tnr += nrs; tsp += sps; tfot += f_
    rr += 1

wn.cell(row=rr, column=2, value="ИТОГО").font = Font(bold=True, size=10)
for c_, v in ((5, tfot), (6, tnr), (7, tsp)):
    cc = wn.cell(row=rr, column=c_, value=Q0(v))
    cc.number_format = "# ##0"; cc.font = Font(bold=True, size=10)
for c_ in range(1, 8):
    wn.cell(row=rr, column=c_).fill = TOT; wn.cell(row=rr, column=c_).border = boxM
rr += 2
wn.merge_cells(start_row=rr, start_column=1, end_row=rr, end_column=7)
c = wn.cell(row=rr, column=1,
            value=f"НР и СП пересчитаны в текущие цены по индексу оплаты труда "
                  f"{money(L['idx']['ot'])} (ЯНАО 1 зона, {L['idx']['period']}).")
c.font = Font(size=9, italic=True)
wn.page_setup.orientation = "landscape"
wn.page_setup.fitToWidth = 1
wn.page_setup.fitToHeight = 0
wn.sheet_properties.pageSetUpPr.fitToPage = True

# ================================================================ ЛИСТ 6: САМОПРОВЕРКА
wc = wb.create_sheet("Самопроверка")
for c, w in enumerate([62, 20, 20, 16, 12], 1):
    wc.column_dimensions[get_column_letter(c)].width = w
wc["A1"] = "САМОПРОВЕРКА СМЕТЫ"
wc["A1"].font = Font(bold=True, size=13)
checks = [
    ("ПЗ базис = ОЗП + ЭМ + МАТ", n(S["pz"]), n(S["ozp"]) + n(S["em"]) + n(S["mat"])),
    ("ФОТ = ОЗП + ЗПМ", n(S["fot"]), n(S["ozp"]) + n(S["zpm"])),
    ("СМР базис = ПЗ + НР + СП", n(S["smr"]), n(S["pz"]) + n(S["nr"]) + n(S["sp"])),
    ("СМР текущие = ПЗтек + НРтек + СПтек", n(S["smr_t"]), n(S["pz_t"]) + n(S["nr_t"]) + n(S["sp_t"])),
    ("ПЗ текущие = ОЗПтек + ЭМтек + МАТтек", n(S["pz_t"]), n(S["ozp_t"]) + n(S["em_t"]) + n(S["mat_t"])),
    ("Итого без НДС = СМР + прайс + перевозка + прочие + ПНР + зим + непредв", n(S["total"]),
     n(S["smr_t"]) + n(S["price"]) + n(S["perevoz"]) + n(S["other"]) + n(S["pnr"])
     + n(S["zim"]) + n(S["nepr"])),
    ("НДС 22 % = 0,22 × итого", n(S["nds"]), n(S["total"]) * NDS_RATE),
    ("Всего с НДС = итого + НДС", n(S["total_vat"]), n(S["total"]) + n(S["nds"])),
]
for c, h in enumerate(["Проверка", "Расчёт", "Контроль", "Дельта", "Итог"], 1):
    cell = wc.cell(row=3, column=c, value=h)
    cell.font = Font(bold=True, size=9); cell.fill = HDR; cell.border = box
rr = 4
for name, a, b in checks:
    wc.cell(row=rr, column=1, value=name).font = Font(size=9)
    for c, v in ((2, a), (3, b), (4, a - b)):
        cc = wc.cell(row=rr, column=c, value=Q2(v))
        cc.number_format = "# ##0.00"; cc.font = Font(size=9)
    ok = "PASS" if abs(a - b) <= D("1") else "FAIL"
    cc = wc.cell(row=rr, column=5, value=ok)
    cc.font = Font(bold=True, size=9, color="1F6B3A" if ok == "PASS" else "B01F1F")
    for c in range(1, 6): wc.cell(row=rr, column=c).border = box
    rr += 1

out = os.path.join(OUTDIR, "01_ЛСР_этап_8.1.1_ФЕР-2020.xlsx")
wb.save(out)
print("XLSX:", out)
print(f"  листов: {len(wb.sheetnames)} — {wb.sheetnames}")
print(f"  без НДС: {money(S['total'])}")
print(f"  НДС 22%: {money(S['nds'])}")
print(f"  с НДС:   {money(S['total_vat'])}")
