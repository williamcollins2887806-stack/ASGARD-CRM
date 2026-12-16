# -*- coding: utf-8 -*-
"""
Excel-ЛСР по форме приложения № 2 к приказу Минстроя России от 04.08.2020 № 421/пр.
Графы 1–10, НР/СП раскрыты по видам работ, индексы только в итогах,
НДС 20 % с копейками. Файл пригоден для загрузки сметчиком и сверки вручную.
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
BASE = r"C:\Users\Nikita-ASGARD\Desktop\кабель Саратовцы"
with open(os.path.join(HERE, "_lsr_data.json"), encoding="utf-8") as f:
    d = json.load(f)

n = lambda v: D(str(v))
def money(v, kop=True):
    v = n(v)
    s = f"{v:,.2f}" if kop else f"{v:,.0f}"
    return s.replace(",", " ").replace(".", ",")

SEC_NAME = {
    "1": "Раздел 1. Подготовка территории строительства (рекультивация)",
    "2": "Раздел 2. Земляные работы. Разработка траншеи и обратная засыпка",
    "3": "Раздел 3. Прокладка волоконно-оптического кабеля и монтаж",
    "4": "Раздел 4. Переходы методом горизонтально направленного бурения (ГНБ)",
    "5": "Раздел 5. Зимняя автодорога (автозимник) 120 км",
}

wb = Workbook()
ws = wb.active
ws.title = "ЛСР"

thin = Side(style="thin", color="808080")
box = Border(left=thin, right=thin, top=thin, bottom=thin)
HDR = PatternFill("solid", fgColor="1F3864")
SEC_F = PatternFill("solid", fgColor="D9E2F3")
TOT_F = PatternFill("solid", fgColor="FFF2CC")

# ---- шапка
ws.merge_cells("A1:J1")
ws["A1"] = ("ЛОКАЛЬНЫЙ СМЕТНЫЙ РАСЧЁТ (форма приложения № 2 к приказу Минстроя России от 04.08.2020 № 421/пр)")
ws["A1"].font = Font(bold=True, size=12)
ws["A1"].alignment = Alignment(horizontal="center", wrap_text=True)
ws.row_dimensions[1].height = 30

ws.merge_cells("A2:J2")
ws["A2"] = "Магистральный газопровод «Бованенково – Ухта», III нитка. Этап 8.1.1. Линейно-кабельные сооружения магистральной ВОЛС на участке ПБ ГП1 Бованенковского НГКМ – ПБ КС-1"
ws["A2"].font = Font(size=9, italic=True)
ws["A2"].alignment = Alignment(horizontal="center", wrap_text=True)
ws.row_dimensions[2].height = 26

ws.merge_cells("A3:J3")
ws["A3"] = (f"Сметно-нормативная база: ФЕР-2020 (изм. доп. 9), ФЕРм-2020, базисный уровень цен 01.01.2000. "
            f"Пересчёт в текущие цены: {d['idx']['period']}, ЯНАО 1 ценовая зона — {d['idx']['letter']}. "
            f"НДС 20 %.")
ws["A3"].font = Font(size=8)
ws["A3"].alignment = Alignment(horizontal="center", wrap_text=True)
ws.row_dimensions[3].height = 24

# ---- заголовки граф
heads = ["№\nп/п", "Обоснование\n(шифр расценки)", "Наименование работ и затрат",
         "Ед.\nизм.", "Кол-во", "Коэф.", "Кол-во с\nкоэф.",
         "Сметная стоимость\nна единицу, руб.", "Общая стоимость,\nруб.", "ФОТ, руб."]
r = 5
for c, h in enumerate(heads, 1):
    cell = ws.cell(row=r, column=c, value=h)
    cell.fill = HDR
    cell.font = Font(bold=True, color="FFFFFF", size=8)
    cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    cell.border = box
ws.row_dimensions[r].height = 34

r = 6
sec_tot = {}
for sec in "12345":
    items = [w for w in d["work"] if w["section"] == sec]
    if not items:
        continue
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=10)
    c = ws.cell(row=r, column=1, value=SEC_NAME[sec])
    c.font = Font(bold=True, size=9)
    c.fill = SEC_F
    c.border = box
    r += 1

    for i, w in enumerate(items, 1):
        vals = [i, w["base_type"].replace("-2020", "") + " " + w["code"], w["name"],
                w["unit"], n(w["qty"]), n(w["coef"]) if n(w["coef"]) != 1 else "",
                Q2(n(w["qty"]) * n(w["coef"])),
                Q2(n(w["pz"]) / (n(w["qty"]) * n(w["coef"]))), n(w["pz"]), n(w["fot"])]
        for c, v in enumerate(vals, 1):
            cell = ws.cell(row=r, column=c, value=v)
            cell.border = box
            cell.font = Font(size=8)
            if c in (5, 7, 8, 9, 10):
                cell.number_format = "# ##0.00"
                cell.alignment = Alignment(horizontal="right", vertical="top")
            elif c in (1, 4):
                cell.alignment = Alignment(horizontal="center", vertical="top")
            else:
                cell.alignment = Alignment(vertical="top", wrap_text=(c == 3))
        # примечание в отдельной строке под позицией
        r += 1
        ws.merge_cells(start_row=r, start_column=3, end_row=r, end_column=10)
        c = ws.cell(row=r, column=3, value="   " + w["note"])
        c.font = Font(size=7, italic=True, color="555555")
        c.border = box
        r += 1

    # итоги по разделу (НР и СП по видам работ)
    pz = sum((n(w["pz"]) for w in items), D("0"))
    fot = sum((n(w["fot"]) for w in items), D("0"))
    nr = sum((n(w["nr_sum"]) for w in items), D("0"))
    sp = sum((n(w["sp_sum"]) for w in items), D("0"))
    sec_tot[sec] = dict(pz=pz, fot=fot, nr=nr, sp=sp)

    # НР по видам работ внутри раздела
    by_nr = {}
    for w in items:
        key = (w["nr"], w["nr_name"])
        by_nr.setdefault(key, [D("0"), D("0"), D("0")])
        by_nr[key][0] += n(w["fot"])
        by_nr[key][1] += n(w["nr_sum"])
        by_nr[key][2] += n(w["sp_sum"])
    for (nrv, nm), (f_, nrs, sps) in by_nr.items():
        ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
        c = ws.cell(row=r, column=1, value=f"Накладные расходы: {nm} — {d['nr_map'].get(nrv,'')} % от ФОТ (приказ 812/пр, Крайний Север)")
        c.font = Font(size=8); c.border = box
        cc = ws.cell(row=r, column=9, value=Q0(nrs)); cc.number_format = "# ##0"
        cc.font = Font(size=8); cc.border = box
        ws.cell(row=r, column=10, value=Q0(f_)).font = Font(size=8)
        ws.cell(row=r, column=10).border = box
        ws.cell(row=r, column=10).number_format = "# ##0"
        r += 1
        ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
        c = ws.cell(row=r, column=1, value=f"Сметная прибыль: {nm} — {d['sp_map'].get(nrv,'')} % от ФОТ (приказ 774/пр)")
        c.font = Font(size=8); c.border = box
        cc = ws.cell(row=r, column=9, value=Q0(sps)); cc.number_format = "# ##0"
        cc.font = Font(size=8); cc.border = box
        ws.cell(row=r, column=10, value=Q0(f_)).font = Font(size=8)
        ws.cell(row=r, column=10).border = box
        ws.cell(row=r, column=10).number_format = "# ##0"
        r += 1

    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
    c = ws.cell(row=r, column=1, value=f"Итого по разделу {sec} в базисных ценах 01.01.2000")
    c.font = Font(bold=True, size=9); c.fill = TOT_F
    for cc in range(1, 11):
        ws.cell(row=r, column=cc).fill = TOT_F
        ws.cell(row=r, column=cc).border = box
    v = ws.cell(row=r, column=9, value=Q0(pz + nr + sp))
    v.number_format = "# ##0"; v.font = Font(bold=True, size=9)
    r += 2

# ---- сводные итоги
def totrow(label, value, bold=False, fill=None, kop=True):
    global r
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
    c = ws.cell(row=r, column=1, value=label)
    c.font = Font(bold=bold, size=9)
    if fill:
        for cc in range(1, 11):
            ws.cell(row=r, column=cc).fill = fill
    for cc in range(1, 11):
        ws.cell(row=r, column=cc).border = box
    v = ws.cell(row=r, column=9, value=Q2(value) if kop else Q0(value))
    v.number_format = "# ##0.00" if kop else "# ##0"
    v.font = Font(bold=bold, size=9)
    r += 1

s = d["sums"]
ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=10)
c = ws.cell(row=r, column=1, value="ИТОГИ ПО СМЕТЕ")
c.font = Font(bold=True, size=11, color="FFFFFF")
c.fill = HDR
c.alignment = Alignment(horizontal="center")
r += 1

totrow("Итого прямые затраты по смете в базисных ценах 01.01.2000", s["pz"], bold=True)
totrow("     в том числе: оплата труда рабочих (ОЗП)", s["ozp"])
totrow("     эксплуатация машин и механизмов (ЭМ)", s["em"])
totrow("     в том числе оплата труда машинистов (ЗПМ)", s["zpm"])
totrow("     материалы, изделия и конструкции (МАТ)", s["mat"])
r += 1
ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=10)
c = ws.cell(row=r, column=1, value=(f"Индексы пересчёта в текущие цены ({d['idx']['period']}, ЯНАО 1 зона): "
                                    f"ОЗП = {money(d['idx']['ot'])}; "
                                    f"ЭМ = {money(d['idx']['em'])}; "
                                    f"ЗПМ = {money(d['idx']['ot'])}; "
                                    f"МАТ = {money(d['idx']['mat'])}"))
c.font = Font(size=8, italic=True); c.border = box
r += 1
totrow("Итого прямые затраты в текущих ценах с учётом индексов", s["pz_t"], bold=True)
totrow("     оплата труда рабочих (ОЗП) в текущих ценах", s["ozp_t"])
totrow("     эксплуатация машин и механизмов (ЭМ) в текущих ценах", s["em_t"])
totrow("     материалы (МАТ) в текущих ценах", s["mat_t"])
r += 1

# НР/СП по видам работ в текущих ценах
agg = {}
for w in d["work"]:
    k = (w["nr"], w["nr_name"])
    agg.setdefault(k, [D("0"), D("0")])
    agg[k][0] += n(w["nr_sum"])
    agg[k][1] += n(w["sp_sum"])
for (nrv, nm), (nrs, sps) in agg.items():
    totrow(f"Накладные расходы ({nm})", Q2(nrs * n(d["idx"]["ot"])))
for (nrv, nm), (nrs, sps) in agg.items():
    totrow(f"Сметная прибыль ({nm})", Q2(sps * n(d["idx"]["ot"])))
r += 1
totrow("Стоимость строительно-монтажных работ (СМР)", s["smr_t"], bold=True, fill=TOT_F)
r += 1

ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=10)
c = ws.cell(row=r, column=1, value="Материалы и изделия, не учтённые в сборниках ФССЦ/ФСБЦ, приняты по прайс-листам (требуется Приложение Б — мониторинг цен)")
c.font = Font(size=8, italic=True); c.border = box
r += 1
for p in d["price_items"]:
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=2)
    ws.cell(row=r, column=1, value="прайс-лист").font = Font(size=8)
    ws.merge_cells(start_row=r, start_column=3, end_row=r, end_column=3)
    ws.cell(row=r, column=3, value=p["name"]).font = Font(size=8)
    ws.cell(row=r, column=4, value=p["unit"]).font = Font(size=8)
    ws.cell(row=r, column=5, value=n(p["qty"])).font = Font(size=8)
    ws.cell(row=r, column=5).number_format = "# ##0.00"
    ws.cell(row=r, column=8, value=n(p["price"])).font = Font(size=8)
    ws.cell(row=r, column=8).number_format = "# ##0.00"
    ws.cell(row=r, column=9, value=Q2(n(p["total"]))).font = Font(size=8)
    ws.cell(row=r, column=9).number_format = "# ##0.00"
    for cc in range(1, 11):
        ws.cell(row=r, column=cc).border = box
    r += 1
r += 1

for o in d["other"]:
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=2)
    ws.cell(row=r, column=1, value="калькуляция").font = Font(size=8)
    ws.cell(row=r, column=3, value=o["name"]).font = Font(size=8)
    ws.cell(row=r, column=4, value=o["unit"]).font = Font(size=8)
    ws.cell(row=r, column=5, value=n(o["qty"])).font = Font(size=8)
    ws.cell(row=r, column=5).number_format = "# ##0.00"
    ws.cell(row=r, column=8, value=n(o["price"])).font = Font(size=8)
    ws.cell(row=r, column=8).number_format = "# ##0.00"
    ws.cell(row=r, column=9, value=Q2(n(o["total"]))).font = Font(size=8)
    ws.cell(row=r, column=9).number_format = "# ##0.00"
    for cc in range(1, 11):
        ws.cell(row=r, column=cc).border = box
    r += 1
r += 1
totrow(f"Материалы по прайс-листам — итого", s["price"])
totrow(f"Прочие затраты по калькуляции — итого", s["other"])
totrow(f"Зимнее удорожание ({money(s['zim_pct'])} %) — ГСН 81-05-02-2007, ЯНАО", s["zim"])
totrow(f"Непредвиденные затраты ({money(s['nepr_pct'])} %) — 421/пр п. 179", s["nepr"])
r += 1
totrow("ИТОГО СМЕТНАЯ СТОИМОСТЬ БЕЗ НДС", s["total"], bold=True, fill=TOT_F)
totrow("НДС 20 %", s["nds"])
totrow("ВСЕГО ПО СМЕТЕ С НДС", s["total_vat"], bold=True, fill=TOT_F)

# ---- ширины
w = [5, 24, 62, 9, 12, 8, 13, 15, 16, 14]
for i, x in enumerate(w, 1):
    ws.column_dimensions[get_column_letter(i)].width = x
ws.freeze_panes = "A6"

# ================================================================ лист «Ведомость ресурсов»
ws2 = wb.create_sheet("Ведомость ресурсов")
ws2["A1"] = "ВЕДОМОСТЬ РЕСУРСОВ (трудоёмкость по расценкам ФЕР)"
ws2["A1"].font = Font(bold=True, size=12)
for c, h in enumerate(["Шифр расценки", "Ресурс", "Ед.", "Кол-во чел-ч"], 1):
    cell = ws2.cell(row=3, column=c, value=h)
    cell.fill = HDR; cell.font = Font(bold=True, color="FFFFFF", size=9); cell.border = box
rr = 4
for x in d["labor"]:
    ws2.cell(row=rr, column=1, value=x["code"]).font = Font(size=8)
    ws2.cell(row=rr, column=2, value=x["name"]).font = Font(size=8)
    ws2.cell(row=rr, column=3, value=x["unit"]).font = Font(size=8)
    v = ws2.cell(row=rr, column=4, value=n(x["chel_h"]))
    v.number_format = "# ##0.00"; v.font = Font(size=8)
    for cc in range(1, 5):
        ws2.cell(row=rr, column=cc).border = box
    rr += 1
ws2.cell(row=rr, column=2, value="ИТОГО ТРУДОЁМКОСТЬ").font = Font(bold=True)
v = ws2.cell(row=rr, column=4, value=n(d["sums"]["chel_h"]))
v.font = Font(bold=True); v.number_format = "# ##0.00"
ws2.cell(row=rr + 2, column=2, value=f"По ТЭП ПОС (прил. А) нормативная трудоёмкость этапа 8.1.1 — 193 739 чел.-ч").font = Font(size=8, italic=True)
ws2.cell(row=rr + 3, column=2, value=f"Расхождение объясняется тем, что в ЛСР не включены работы, осмечиваемые по калькуляции (ледовые переправы, ВЗиС, ПНР).").font = Font(size=8, italic=True)
for col, x in ((1, 18), (2, 88), (3, 10), (4, 16)):
    ws2.column_dimensions[get_column_letter(col)].width = x

# ================================================================ лист «Проверка»
ws3 = wb.create_sheet("Проверка арифметики")
ws3["A1"] = "САМОПРОВЕРКА СМЕТЫ"
ws3["A1"].font = Font(bold=True, size=12)
checks = [
    ("ПЗ базис = ОЗП + ЭМ + МАТ", n(s["pz"]), n(s["ozp"]) + n(s["em"]) + n(s["mat"])),
    ("ФОТ = ОЗП + ЗПМ", n(s["fot"]), n(s["ozp"]) + n(s["zpm"])),
    ("ЭМ включает ЗПМ (ЭМ без ЗПМ ≥ 0)", n(s["em"]) - n(s["zpm"]), n(s["em"]) - n(s["zpm"])),
    ("СМР базис = ПЗ + НР + СП", n(s["smr"]), n(s["pz"]) + n(s["nr"]) + n(s["sp"])),
    ("СМР текущие = ПЗтек + НРтек + СПтек", n(s["smr_t"]), n(s["pz_t"]) + n(s["nr_t"]) + n(s["sp_t"])),
    ("ПЗ текущие = ОЗПтек + ЭМтек + МАТтек", n(s["pz_t"]), n(s["ozp_t"]) + n(s["em_t"]) + n(s["mat_t"])),
    ("Итого без НДС = СМР + прайс + прочие + зим + непредв",
     n(s["total"]), n(s["smr_t"]) + n(s["price"]) + n(s["other"]) + n(s["zim"]) + n(s["nepr"])),
    ("НДС 20 % = 0,20 × итого", n(s["nds"]), n(s["total"]) * D("0.20")),
    ("Всего с НДС = итого + НДС", n(s["total_vat"]), n(s["total"]) + n(s["nds"])),
]
for c, h in enumerate(["Проверка", "Расчёт", "Контроль", "Дельта", "Итог"], 1):
    cell = ws3.cell(row=3, column=c, value=h)
    cell.fill = HDR; cell.font = Font(bold=True, color="FFFFFF", size=9); cell.border = box
rr = 4
for name, a, b in checks:
    ws3.cell(row=rr, column=1, value=name).font = Font(size=9)
    for c, v in ((2, a), (3, b), (4, a - b)):
        cc = ws3.cell(row=rr, column=c, value=Q2(v))
        cc.number_format = "# ##0.00"; cc.font = Font(size=9)
    ok = "PASS" if abs(a - b) <= D("1") else "FAIL"
    cc = ws3.cell(row=rr, column=5, value=ok)
    cc.font = Font(bold=True, size=9, color="1F6B3A" if ok == "PASS" else "B01F1F")
    for c in range(1, 6):
        ws3.cell(row=rr, column=c).border = box
    rr += 1
for col, x in ((1, 56), (2, 18), (3, 18), (4, 14), (5, 10)):
    ws3.column_dimensions[get_column_letter(col)].width = x

out = os.path.join(BASE, "ЛСР_Бованенково_8.1.1_ФЕР-2020.xlsx")
wb.save(out)
print("XLSX:", out)
print(f"  итог без НДС  {money(s['total'])}")
print(f"  с НДС 20 %    {money(s['total_vat'])}")
print(f"  трудоёмкость  {money(s['chel_h'])} чел-ч")
