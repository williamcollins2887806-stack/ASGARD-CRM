# -*- coding: utf-8 -*-
"""Excel: сравнение Газпром / Мы / Игорь + детализация по КЛС."""
import json, os, sys
from decimal import Decimal as D, ROUND_HALF_UP
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, PatternFill, Border, Side
from openpyxl.utils import get_column_letter

sys.stdout.reconfigure(encoding="utf-8")
H = os.path.dirname(os.path.abspath(__file__))
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС"
S = json.load(open(os.path.join(H, "_gp_summary.json"), encoding="utf-8"))
G = json.load(open(os.path.join(H, "_gp_gnb.json"), encoding="utf-8"))
R2 = json.load(open(os.path.join(H, "_razbor2.json"), encoding="utf-8"))
R3 = json.load(open(os.path.join(H, "_razbor3.json"), encoding="utf-8"))
n = lambda v: D(str(v))
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)

thin = Side(style="thin", color="808080")
box = Border(left=thin, right=thin, top=thin, bottom=thin)
HDR = PatternFill("solid", fgColor="1F3864")
GPF = PatternFill("solid", fgColor="DDEBF7")
MYF = PatternFill("solid", fgColor="E2EFDA")
IGF = PatternFill("solid", fgColor="FCE4EC")
TOT = PatternFill("solid", fgColor="FFF2CC")

wb = Workbook()
ws = wb.active
ws.title = "Сравнение"

for c, w in enumerate([46, 20, 20, 20, 44], 1):
    ws.column_dimensions[get_column_letter(c)].width = w

ws.merge_cells("A1:E1")
c = ws["A1"]
c.value = "СРАВНЕНИЕ: СМЕТЫ ГАЗПРОМА / НАША СМЕТА / ЦИФРЫ ИГОРЯ"
c.font = Font(bold=True, size=14); c.alignment = Alignment(horizontal="center")
ws.row_dimensions[1].height = 24

ws.merge_cells("A2:E2")
c = ws["A2"]
c.value = ("Сметы Газпрома: ООО «Газпром проектирование», Саратовский филиал. "
           "GrandSmeta, ФСНБ-2022 (ГЭСН-2022, Изм. 1-16), база 01.01.2022, цены 01.01.2025, "
           "ресурсный метод. 86 смет: 28 СМР + 58 материалов/рекультивации.")
c.font = Font(size=8, italic=True); c.alignment = Alignment(horizontal="center", wrap_text=True)
ws.row_dimensions[2].height = 26

heads = ["Показатель", "ГАЗПРОМ\n(цены 01.01.2025)", "МЫ\n(ФЕР-2020, 2026)",
         "ИГОРЬ\n(его цифры)", "Комментарий"]
r = 4
for i, h in enumerate(heads, 1):
    cell = ws.cell(row=r, column=i, value=h)
    cell.font = Font(bold=True, size=9)
    cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    cell.border = box
    fill = {1: HDR, 2: GPF, 3: MYF, 4: IGF, 5: HDR}[i]
    cell.fill = fill
    if i in (1, 5):
        cell.font = Font(bold=True, size=9, color="FFFFFF")
ws.row_dimensions[r].height = 34

smr = n(S["totals"]["smr"]); mat = n(S["totals"]["other"]); grand = n(S["totals"]["grand"])
tw = n(S["totals"]["trud_all"]); tm = n(S["totals"]["mech_all"])
gg = n(G["total_gnb"]); gm = n(G["total_m"])
our_total = n(R2["cost"]); our_smr = D("570752046"); our_gnb = n(R2["gnb_mine"])
our_zim = n(R2["zim_mine"]); our_trud = D("112389")
i_gnb = n(R3["gnb_sub"]); i_zim = n(R3["zim_sub"]); i_total = n(R2["igor"])

DATA = [
    ("ИТОГО СМЕТНАЯ СТОИМОСТЬ", grand, our_total, i_total,
     "Газпром — только главы 1-7 (без зимника, ВЗиС, прочих)"),
    ("в том числе СМР", smr, our_smr, None, "Строительно-монтажные работы"),
    ("в том числе материалы, оборудование, рекультивация", mat, None, None,
     "Газпром: 14 смет материалов + 28 рекультивации"),
    ("", None, None, None, ""),
    ("ГНБ — стоимость", gg, our_gnb, i_gnb, "Переходы методом горизонтального бурения"),
    ("ГНБ — проходка, м", gm, D("4778"), D("4778"), "Газпром 4 887 м, мы 4 778 м (ПОС табл. 8.5)"),
    ("ГНБ — цена за 1 м", Q2(gg / gm), Q2(our_gnb / D("4778")), Q2(i_gnb / D("4778")),
     "Газпром ГЭСН04-01-086-03, мы ФЕР 25-10-001-01"),
    ("", None, None, None, ""),
    ("ЗИМНИК — стоимость", D("0"), our_zim, i_zim,
     "У ГАЗПРОМА В СМЕТАХ НЕТ ЗИМНИКА ВООБЩЕ"),
    ("Зимник — км", D("0"), D("120"), D("120"), "Прил. 1 к КП: «зимник 120 км»"),
    ("", None, None, None, ""),
    ("Трудоёмкость рабочих, чел-ч", tw, our_trud, None,
     "Газпром: ресурсный метод по ГЭСН-2022"),
    ("Трудоёмкость механизаторов, чел-ч", tm, D("0"), None, "В ФЕР механизаторы внутри ЭМ"),
    ("ИТОГО трудоёмкость, чел-ч", tw + tm, our_trud, None,
     f"Отношение {(tw + tm) / our_trud:.2f}×"),
    ("", None, None, None, ""),
    ("Стоимость 1 км трассы (145 км)", Q2(grand / D("145")), Q2(our_total / D("145")),
     Q2(i_total / D("145")), ""),
]
r += 1
for name, gp, mine, igor, note in DATA:
    if not name:
        r += 1
        continue
    ws.cell(row=r, column=1, value=name).font = Font(size=9, bold=name.startswith(("ИТОГО", "ГНБ", "ЗИМНИК")))
    for col, v in ((2, gp), (3, mine), (4, igor)):
        cell = ws.cell(row=r, column=col)
        if v is not None:
            cell.value = float(v)
            cell.number_format = "# ##0" if v > 1000 else "# ##0.00"
        cell.alignment = Alignment(horizontal="right")
        cell.font = Font(size=9)
    ws.cell(row=r, column=5, value=note).font = Font(size=8, color="555555")
    ws.cell(row=r, column=5).alignment = Alignment(wrap_text=True)
    for c_ in range(1, 6):
        ws.cell(row=r, column=c_).border = box
    if name.startswith(("ИТОГО", "ГНБ", "ЗИМНИК")):
        for c_ in range(1, 6):
            ws.cell(row=r, column=c_).fill = TOT
    r += 1

# ================================================================ лист 2: по КЛС
ws2 = wb.create_sheet("Сметы Газпрома поКЛС")
for c, w in enumerate([10, 8, 18, 18, 18, 12, 12, 12, 12, 34], 1):
    ws2.column_dimensions[get_column_letter(c)].width = w
ws2.merge_cells("A1:J1")
c = ws2["A1"]; c.value = "СМЕТЫ ГАЗПРОМА ПО УЧАСТКАМ КЛС (цены 01.01.2025, без НДС)"
c.font = Font(bold=True, size=13); c.alignment = Alignment(horizontal="center")

heads2 = ["КЛС", "Смет", "Кабель, ₽", "Земляные, ₽", "ВСЕГО СМР, ₽",
          "Труд каб, ч", "Труд зем, ч", "Маш каб, ч", "Маш зем, ч", "Примечание"]
for i, h in enumerate(heads2, 1):
    cell = ws2.cell(row=3, column=i, value=h)
    cell.font = Font(bold=True, size=9, color="FFFFFF"); cell.fill = HDR
    cell.alignment = Alignment(horizontal="center", wrap_text=True); cell.border = box

r2 = 4
tg = dict(kab=D("0"), zem=D("0"), kt=D("0"), zt=D("0"), km=D("0"), zm=D("0"))
for k, gv in sorted(S["groups"].items(), key=lambda t: int(t[0][3:]) if t[0][3:].isdigit() else 99):
    kab, zem = n(gv["kab"]), n(gv["zem"])
    kt, zt = n(gv["kab_t"]), n(gv["zem_t"])
    km, zm = n(gv["kab_m"]), n(gv["zem_m"])
    ws2.cell(row=r2, column=1, value=k).font = Font(size=9, bold=True)
    ws2.cell(row=r2, column=2, value=2).alignment = Alignment(horizontal="center")
    for col, v in ((3, kab), (4, zem), (5, kab + zem), (6, kt), (7, zt), (8, km), (9, zm)):
        cc = ws2.cell(row=r2, column=col, value=float(v))
        cc.number_format = "# ##0"; cc.font = Font(size=9)
        cc.alignment = Alignment(horizontal="right")
    for c_ in range(1, 10): ws2.cell(row=r2, column=c_).border = box
    tg["kab"] += kab; tg["zem"] += zem; tg["kt"] += kt; tg["zt"] += zt
    tg["km"] += km; tg["zm"] += zm
    r2 += 1

ws2.cell(row=r2, column=1, value="ИТОГО").font = Font(bold=True, size=10)
ws2.cell(row=r2, column=2, value=28).alignment = Alignment(horizontal="center")
for col, v in ((3, tg["kab"]), (4, tg["zem"]), (5, tg["kab"] + tg["zem"]),
               (6, tg["kt"]), (7, tg["zt"]), (8, tg["km"]), (9, tg["zm"])):
    cc = ws2.cell(row=r2, column=col, value=float(v))
    cc.number_format = "# ##0"; cc.font = Font(bold=True, size=10)
    cc.alignment = Alignment(horizontal="right")
for c_ in range(1, 10):
    ws2.cell(row=r2, column=c_).fill = TOT; ws2.cell(row=r2, column=c_).border = box

r2 += 2
ws2.merge_cells(start_row=r2, start_column=1, end_row=r2, end_column=10)
c = ws2.cell(row=r2, column=1,
             value=f"Всего СМР: {float(smr):,.2f} ₽ | Трудоёмкость рабочих: {float(tw):,.0f} чел-ч | "
                   f"Механизаторов: {float(tm):,.0f} чел-ч | Итого: {float(tw+tm):,.0f} чел-ч")
c.font = Font(size=9, italic=True)

# ================================================================ лист 3: блоки
ws3 = wb.create_sheet("Структура цены Газпрома")
for c, w in enumerate([54, 20, 12], 1):
    ws3.column_dimensions[get_column_letter(c)].width = w
ws3.merge_cells("A1:C1")
c = ws3["A1"]; c.value = "СТРУКТУРА ЦЕНЫ ПО СМЕТАМ ГАЗПРОМА (цены 01.01.2025)"
c.font = Font(bold=True, size=13); c.alignment = Alignment(horizontal="center")

for i, h in enumerate(["Блок", "Сумма, ₽", "Смет"], 1):
    cell = ws3.cell(row=3, column=i, value=h)
    cell.font = Font(bold=True, size=9, color="FFFFFF"); cell.fill = HDR
    cell.alignment = Alignment(horizontal="center"); cell.border = box

r3 = 4
BLOCKS = [
    ("СМР: кабельные линии связи (14 участков КЛС)", tg["kab"], 14),
    ("СМР: земляные работы (14 участков)", tg["zem"], 14),
    ("Основные материалы поставки подрядчика", n(S["cats"]["Основные материалы поставки подрядчика"][0]), 14),
    ("Прочие МТР поставки подрядчика", n(S["cats"]["Прочие МТР поставки подрядчика"][0]), 14),
    ("Биологическая рекультивация", n(S["cats"]["Биологическая рекультивация"][0]), 14),
    ("Техническая рекультивация", n(S["cats"]["Техническая рекультивация"][0]), 14),
    ("Оборудование поставки подрядчика", n(S["cats"]["Оборудование поставки подрядчика"][0]), 2),
]
tot3 = D("0")
for name, v, cnt in BLOCKS:
    ws3.cell(row=r3, column=1, value=name).font = Font(size=9)
    cc = ws3.cell(row=r3, column=2, value=float(v))
    cc.number_format = "# ##0.00"; cc.font = Font(size=9)
    cc.alignment = Alignment(horizontal="right")
    ws3.cell(row=r3, column=3, value=cnt).alignment = Alignment(horizontal="center")
    for c_ in range(1, 4): ws3.cell(row=r3, column=c_).border = box
    tot3 += v
    r3 += 1

ws3.cell(row=r3, column=1, value="ИТОГО").font = Font(bold=True, size=10)
cc = ws3.cell(row=r3, column=2, value=float(tot3))
cc.number_format = "# ##0.00"; cc.font = Font(bold=True, size=10)
cc.alignment = Alignment(horizontal="right")
ws3.cell(row=r3, column=3, value=86).alignment = Alignment(horizontal="center")
for c_ in range(1, 4):
    ws3.cell(row=r3, column=c_).fill = TOT; ws3.cell(row=r3, column=c_).border = box

r3 += 2
ws3.merge_cells(start_row=r3, start_column=1, end_row=r3, end_column=3)
c = ws3.cell(row=r3, column=1,
             value="Сверка с КП № 11/402: «ИТОГО ПО ГЛАВАМ 1-7 в ценах 01.01.2025» = 430 378,86 тыс. руб. "
                   "Совпадение точное до копейки — значит это те самые сметы.")
c.font = Font(size=9, italic=True); c.alignment = Alignment(wrap_text=True)

# ================================================================ лист 4: ЗИМНИК
ws4 = wb.create_sheet("Зимник — главный вопрос")
for c, w in enumerate([50, 22, 22, 50], 1):
    ws4.column_dimensions[get_column_letter(c)].width = w
ws4.merge_cells("A1:D1")
c = ws4["A1"]; c.value = "ЗИМНИК: ПОЧЕМУ ЕГО НЕТ У ГАЗПРОМА"
c.font = Font(bold=True, size=13); c.alignment = Alignment(horizontal="center")

TEXT = [
    ("Что искали", "Результат", "Что это значит"),
    ("Позиции со словами «автозим», «зимняя дорога», «снег», «ледовые переправы», "
     "«намораживание» в 28 сметах СМР", "0 позиций",
     "В сметах Газпрома зимника НЕТ вообще. Ни одной строки."),
    ("Позиции по ГНБ", "59 позиций на 128,6 млн ₽",
     "ГНБ в сметах есть — по ГЭСН04-01-086-03"),
    ("Что это значит для Игоря", "420 млн за зимник — ВНЕ сметы",
     "Либо зимник финансируется отдельно (глава 8 ССР: временные здания, "
     "или глава 9: прочие), либо подрядчик строит его за свой счёт"),
    ("Что это значит для нас", "56,6 млн в нашей смете",
     "Мы заложили зимник по расценкам на снег. Газпром его не заложил вообще"),
    ("Риск", "420 млн против 0 в смете",
     "Если Игорь тратит 420 млн на то, чего нет в смете, — эти деньги "
     "он берёт из других статей. Отсюда дефицит"),
]
r4 = 3
for i, (a, b, cc) in enumerate(TEXT):
    for j, v in enumerate((a, b, cc), 1):
        cell = ws4.cell(row=r4, column=j, value=v)
        cell.font = Font(size=9, bold=(i == 0))
        cell.alignment = Alignment(wrap_text=True, vertical="top")
        cell.border = box
        if i == 0:
            cell.fill = HDR; cell.font = Font(size=9, bold=True, color="FFFFFF")
        if i == 1:
            cell.fill = IGF
    ws4.row_dimensions[r4].height = 34
    r4 += 1

# ================================================================ лист 5: ГНБ
ws5 = wb.create_sheet("ГНБ — детально")
for c, w in enumerate([48, 20, 20, 20], 1):
    ws5.column_dimensions[get_column_letter(c)].width = w
ws5.merge_cells("A1:D1")
c = ws5["A1"]; c.value = "ГНБ: СРАВНЕНИЕ ТРЁХ РАСЧЁТОВ"
c.font = Font(bold=True, size=13); c.alignment = Alignment(horizontal="center")

heads5 = ["Показатель", "ГАЗПРОМ", "МЫ", "ИГОРЬ"]
for i, h in enumerate(heads5, 1):
    cell = ws5.cell(row=3, column=i, value=h)
    cell.font = Font(bold=True, size=9, color="FFFFFF"); cell.fill = HDR
    cell.alignment = Alignment(horizontal="center"); cell.border = box

ROWS5 = [
    ("Расценка / метод", "ГЭСН04-01-086-03", "ФЕР 25-10-001-01/-16", "не предоставлено"),
    ("База цен", "01.01.2022 → 01.01.2025", "01.01.2000 → 2026", "не предоставлено"),
    ("Метод", "ресурсный", "базисно-индексный", "не предоставлено"),
    ("Проходка, м", f"{float(gm):,.0f}", "4 778", "4 778"),
    ("Стоимость, ₽", f"{float(gg):,.0f}", f"{float(our_gnb):,.2f}", f"{float(i_gnb):,.0f}"),
    ("Цена за 1 м, ₽", f"{float(gg/gm):,.0f}", f"{float(our_gnb/D('4778')):,.0f}", f"{float(i_gnb/D('4778')):,.0f}"),
    ("Разница к Газпрому", "1,00×", f"{float(our_gnb/gg):.2f}×", f"{float(i_gnb/gg):.2f}×"),
    ("Оценка на 2027 (индекс 1,35)", f"{float(gg*D('1.35')):,.0f}", "—", "—"),
    ("Вердикт", "нормативная база", "близко к Газпрому",
     "завышено в 3 раза к Газпрому и в 3,1 к нам"),
]
r5 = 4
for i, row in enumerate(ROWS5):
    for j, v in enumerate(row, 1):
        cell = ws5.cell(row=r5, column=j, value=v)
        cell.font = Font(size=9, bold=(i >= 3))
        cell.alignment = Alignment(wrap_text=True, vertical="top")
        cell.border = box
        if i == 8:
            cell.fill = IGF
    r5 += 1

out = os.path.join(OUT, "07_Сравнение_Газпром_Мы_Игорь.xlsx")
wb.save(out)
print("XLSX:", out, "| листов:", len(wb.sheetnames))
