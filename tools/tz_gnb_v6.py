# -*- coding: utf-8 -*-
"""
ТЗ на ГНБ v6. С первой страницы — что сделать + ведомость.
Источник: ПОС Том 5.1, табл. 8.5 (17 переходов, 4 778 м бурения, 2×Ø110).
Цены не включаются.
"""
import sys
sys.stdout.reconfigure(encoding="utf-8")
from docx import Document
from docx.shared import Pt, Cm, Mm
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml.ns import qn
from docx.oxml import OxmlElement
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, Border, Side, PatternFill

OUT_DOC = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\22_ТЗ_ГНБ_для_субподрядчика.docx"
OUT_XLS = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\22_Ведомость_объёмов_ГНБ.xlsx"

d = Document()
st = d.styles["Normal"]
st.font.name = "Times New Roman"; st.font.size = Pt(11)
st.element.rPr.rFonts.set(qn("w:eastAsia"), "Times New Roman")
pf = st.paragraph_format
pf.space_before = Pt(0); pf.space_after = Pt(0)
pf.line_spacing_rule = WD_LINE_SPACING.MULTIPLE; pf.line_spacing = 1.15

sec = d.sections[0]
sec.page_width = Mm(210); sec.page_height = Mm(297)
sec.left_margin = Mm(25); sec.right_margin = Mm(15)
sec.top_margin = Mm(18); sec.bottom_margin = Mm(18)

def _fld(k):
    e = OxmlElement("w:fldChar"); e.set(qn("w:fldCharType"), k); return e

def page_numbers(s):
    p = s.footer.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = p.add_run(); r.font.name = "Times New Roman"; r.font.size = Pt(10)
    r._r.append(_fld("begin"))
    it = OxmlElement("w:instrText"); it.set(qn("xml:space"), "preserve")
    it.text = " PAGE "
    r._r.append(it); r._r.append(_fld("separate")); r._r.append(_fld("end"))

page_numbers(sec)
IND = Cm(1.0)

def body(t, fi=True, size=11, bold=False, after=3, align=WD_ALIGN_PARAGRAPH.JUSTIFY):
    p = d.add_paragraph(); r = p.add_run(t)
    r.font.size = Pt(size); r.bold = bold; r.font.name = "Times New Roman"
    p.alignment = align
    if fi: p.paragraph_format.first_line_indent = IND
    p.paragraph_format.space_after = Pt(after)
    return p

def h1(t):
    p = d.add_paragraph(); r = p.add_run(t)
    r.bold = True; r.font.size = Pt(12); r.font.name = "Times New Roman"
    p.paragraph_format.first_line_indent = Cm(0)
    p.paragraph_format.space_before = Pt(12); p.paragraph_format.space_after = Pt(6)
    p.paragraph_format.keep_with_next = True
    return p

def h2(t):
    p = d.add_paragraph(); r = p.add_run(t)
    r.bold = True; r.font.size = Pt(11); r.font.name = "Times New Roman"
    p.paragraph_format.first_line_indent = Cm(0)
    p.paragraph_format.space_before = Pt(8); p.paragraph_format.space_after = Pt(3)
    p.paragraph_format.keep_with_next = True
    return p

def item(n, t):
    p = d.add_paragraph(); r = p.add_run(f"{n} {t}" if n else t)
    r.font.size = Pt(11); r.font.name = "Times New Roman"
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    p.paragraph_format.left_indent = Cm(0.8)
    p.paragraph_format.first_line_indent = Cm(-0.8) if n else Cm(0)
    p.paragraph_format.space_after = Pt(2)
    return p

def dash(t, sub=False):
    p = d.add_paragraph(); r = p.add_run(f"\u2013 {t}")
    r.font.size = Pt(11); r.font.name = "Times New Roman"
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    p.paragraph_format.left_indent = Cm(1.0 if not sub else 1.6)
    p.paragraph_format.first_line_indent = Cm(-0.5)
    p.paragraph_format.space_after = Pt(1)
    return p

def cap(n, t):
    p = d.add_paragraph(); r = p.add_run(f"Таблица {n} \u2013 {t}")
    r.font.size = Pt(10); r.font.name = "Times New Roman"
    p.paragraph_format.first_line_indent = Cm(0)
    p.paragraph_format.space_before = Pt(6); p.paragraph_format.space_after = Pt(2)
    p.paragraph_format.keep_with_next = True
    return p

def note(t):
    p = d.add_paragraph(); r = p.add_run(f"Примечание \u2013 {t}")
    r.font.size = Pt(9); r.font.name = "Times New Roman"
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    p.paragraph_format.first_line_indent = Cm(0)
    p.paragraph_format.space_before = Pt(2); p.paragraph_format.space_after = Pt(4)
    return p

def tbl(n, cap_t, rows, widths, size=8, right=(), center=()):
    if cap_t: cap(n, cap_t)
    t = d.add_table(rows=len(rows), cols=len(rows[0]))
    t.style = "Table Grid"; t.alignment = WD_TABLE_ALIGNMENT.CENTER; t.autofit = False
    for i, row in enumerate(rows):
        trPr = t.rows[i]._tr.get_or_add_trPr()
        if i == 0:
            th = OxmlElement("w:tblHeader"); th.set(qn("w:val"), "true"); trPr.append(th)
        trPr.append(OxmlElement("w:cantSplit"))
        for j, val in enumerate(row):
            c = t.cell(i, j); c.text = ""
            p = c.paragraphs[0]
            p.paragraph_format.space_before = Pt(1); p.paragraph_format.space_after = Pt(1)
            p.paragraph_format.line_spacing = 1.0
            p.paragraph_format.first_line_indent = Cm(0)
            if i == 0 or j in center: p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            elif j in right: p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            else: p.alignment = WD_ALIGN_PARAGRAPH.LEFT
            r = p.add_run(str(val)); r.font.size = Pt(size); r.font.name = "Times New Roman"
            if i == 0 or (i == len(rows) - 1 and str(row[0]) in ("", "ИТОГО") or str(row[1]) == "ИТОГО"):
                r.bold = True
            c.width = Cm(widths[j])
    for i in range(len(rows)):
        for j in range(len(widths)):
            t.cell(i, j).width = Cm(widths[j])
    d.add_paragraph().paragraph_format.space_after = Pt(0)
    return t

# ----- ДАННЫЕ ПОС 8.5 -----
DATA = [
 (1, "Подъездная автодорога к КГС № 65", [("супесь", 55)]),
 (2, "Подъездная автодорога к аэропорту", [("суглинок", 45)]),
 (3, "Газосборные коллекторы, метанолопроводы (ПК 33,73–35,51)",
     [("суглинок", 255), ("супесь", 15)]),
 (4, "Газопровод подключения ГП-1 (осн. и рез. нитка) и ВЛ 10 кВ к КУ № 3",
     [("суглинок", 163)]),
 (5, "р. Морды-Яха", [("суглинок", 366)]),
 (6, "Озеро без названия (ПК 135+03)", [("супесь", 89), ("песок", 66)]),
 (7, "Газопровод подключения ГП-2, нитки 1, 2", [("суглинок", 187)]),
 (8, "Подъездная автодорога к ВП", [("суглинок", 39)]),
 (9, "р. Седаты-Яха", [("суглинок", 71), ("супесь", 128), ("песок", 220)]),
 (10, "Озеро (ПК 1213+87) и р. Мюмнявхэвхы-Яха", [("суглинок", 283), ("песок", 183)]),
 (11, "Озеро (ПК 1249+28–1254+82) и р. Няхар-Яха", [("супесь", 291), ("песок", 654)]),
 (12, "Озеро (ПК 1262+44)", [("супесь", 206), ("песок", 98)]),
 (13, "Межозерная протока (ПК 1269+14)", [("супесь", 143), ("песок", 153)]),
 (14, "МГ Бованенково – Ухта, нитка 2 (ПК 1399+54)", [("песок", 98)]),
 (15, "Коммуникации (ПК 1400+74–1401+66)", [("песок", 184)]),
 (16, "Подъездная автодорога к КУ № 4 МГ", [("песок", 136)]),
 (17, "р. Юмбыды-Яха", [("супесь", 532), ("песок", 118)]),
]

MAT = [
 (1, 55, 55, 17, 0, 0, 57, 1.3),
 (2, 45, 40, 12, 0, 30, 42, 0.8),
 (3, 270, 242, 73, 0, 172, 252, 5.1),
 (4, 163, 149, 45, 0, 113, 155, 3.3),
 (5, 366, 330, 100, 0, 249, 344, 6.9),
 (6, 155, 169, 52, 0, 0, 177, 4.1),
 (7, 187, 165, 49, 0, 124, 172, 3.4),
 (8, 39, 34, 10, 0, 26, 36, 0.7),
 (9, 419, 459, 141, 0, 50, 478, 10.9),
 (10, 466, 481, 147, 0, 197, 500, 10.6),
 (11, 945, 1094, 337, 0, 0, 1137, 26.4),
 (12, 304, 326, 100, 0, 0, 339, 7.9),
 (13, 296, 331, 101, 0, 0, 344, 8.0),
 (14, 98, 120, 37, 0, 0, 124, 2.9),
 (15, 184, 227, 70, 0, 0, 236, 5.5),
 (16, 136, 168, 52, 0, 0, 174, 4.0),
 (17, 650, 679, 208, 0, 0, 707, 16.4),
]

# ==================== ТИТУЛ (короткий) ====================
p = d.add_paragraph(); p.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = p.add_run("ООО «АСГАРД-СЕРВИС»"); r.bold = True; r.font.size = Pt(12); r.font.name = "Times New Roman"

p = d.add_paragraph(); p.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = p.add_run("ТЕХНИЧЕСКОЕ ЗАДАНИЕ"); r.bold = True; r.font.size = Pt(16); r.font.name = "Times New Roman"
p.paragraph_format.space_before = Pt(18); p.paragraph_format.space_after = Pt(4)

p = d.add_paragraph(); p.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = p.add_run("на устройство закрытых переходов методом ГНБ\n"
              "(горизонтально-направленное бурение)")
r.font.size = Pt(12); r.font.name = "Times New Roman"
p.paragraph_format.space_after = Pt(8)

p = d.add_paragraph(); p.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = p.add_run("Объект: этап 8.1.1. ВОЛС ПБ ГП1 Бованенково – ПБ КС-1\n"
              "(МГ Бованенково – Ухта, III нитка). Код стройки 051-2001182")
r.font.size = Pt(10); r.font.name = "Times New Roman"
p.paragraph_format.space_after = Pt(6)

p = d.add_paragraph(); p.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = p.add_run("Шифр: ТЗ-ГНБ-8.1.1-2026  |  Источник объёмов: ПОС табл. 8.5")
r.font.size = Pt(9); r.font.name = "Times New Roman"
p.paragraph_format.space_after = Pt(10)

# ==================== 1 ЧТО НУЖНО СДЕЛАТЬ ====================
h1("1 Что нужно сделать")
body("Субподрядчик выполняет полный цикл работ по устройству закрытых подземных "
     "переходов методом ГНБ под дорогами, газопроводами, озёрами и реками на трассе ВОЛС.", fi=False)

h2("1.1 Суть работ одной фразой")
body("Пробурить 17 скважин общей длиной 4 778 м и в каждую скважину затянуть "
     "две полиэтиленовые трубы Ø110 мм (основную и резервную) — итого 9 556 м труб.",
     fi=False, bold=True)

h2("1.2 Цифры для сметы")
ROWS_SUM = [
 ["Показатель", "Значение"],
 ["Число переходов (участков ГНБ)", "17"],
 ["Суммарная длина бурения (скважин)", "4 778 м"],
 ["Труб в одной скважине", "2 шт. (основная + резервная)"],
 ["Диаметр труб", "Ø 110 мм, полиэтилен"],
 ["Суммарная длина труб", "9 556 м (= 4 778 × 2)"],
 ["Диаметр скважины после расширения", "400 мм"],
 ["Буровой раствор", "5 069 м³"],
 ["Бентонит", "118,2 т"],
 ["Шлам (отходы бурения)", "5 274 м³"],
 ["Срок работ", "01.01.2027 – 30.06.2027"],
 ["Район", "Ямальский р-н ЯНАО, многолетняя мерзлота"],
]
tbl("1", "Сводные объёмы работ", ROWS_SUM, [9.5, 8.0], size=10)

h2("1.3 Переходы под реками и водотоками (из 17)")
dash("№ 5 — р. Морды-Яха, 366 м бурения, 732 м труб;")
dash("№ 9 — р. Седаты-Яха, 419 м бурения, 838 м труб;")
dash("№ 10 — озеро + р. Мюмнявхэвхы-Яха, 466 м / 932 м труб;")
dash("№ 11 — озеро + р. Няхар-Яха, 945 м / 1 890 м труб (самый длинный);")
dash("№ 13 — межозерная протока, 296 м / 592 м труб;")
dash("№ 17 — р. Юмбыды-Яха, 650 м / 1 300 м труб.")

h2("1.4 Состав работ по каждому переходу")
dash("устройство площадок входа и выхода;")
dash("котлованы, монтаж бурового агрегата, заземление, анкеровка;")
dash("пилотное бурение с навигацией;")
dash("расширение скважины до Ø400 мм;")
dash("калибровка;")
dash("протаскивание пакета из двух труб Ø110 мм в одну скважину;")
dash("затяжка кабеля в основную трубу, протяжка в резервную;")
dash("оптические трубопроводные камеры на концах;")
dash("засыпка котлованов, рекультивация, вывоз шлама;")
dash("исполнительная документация и сдача перехода.")

# ==================== 2 ВЕДОМОСТЬ ====================
h1("2 Ведомость объёмов работ")
body("Перечень принят по проекту организации строительства, таблица 8.5. "
     "По каждому переходу — две трубы Ø110 в одну скважину.", fi=False)

ROWS = [["№", "Пересекаемая преграда", "Грунт", "Участок, м", "Переход, м", "Труб Ø110, м"]]
TL = 0
for n, pr, layers in DATA:
    L = sum(x[1] for x in layers)
    TL += L
    for i, (g, l) in enumerate(layers):
        ROWS.append([
            n if i == 0 else "",
            pr if i == 0 else "",
            g, l,
            L if i == 0 else "",
            L * 2 if i == 0 else "",
        ])
ROWS.append(["", "ИТОГО", "", TL, TL, TL * 2])
assert TL == 4778, f"сумма длин = {TL}, ожидалось 4778"
tbl("2", "Ведомость переходов ГНБ (17 участков)", ROWS,
    [1.2, 7.0, 2.0, 2.2, 2.3, 2.8], right=(3, 4, 5), center=(0,), size=8)
note("колонка «Труб Ø110, м» = длина перехода × 2 (основная + резервная труба).")
note("переходы № 3, 6, 9–13, 17 состоят из участков с разным грунтом; длина перехода — сумма участков.")

h2("2.1 Раствор, реагенты, шлам")
ROWS = [["№", "Бурение, м", "Раствор, м³", "Сода, кг", "Ксантан, кг", "РНРА, кг", "Шлам, м³", "Бентонит, т"]]
sR = sS = sN = sSh = sB = 0.0
for n, L, rast, soda, ks, rnra, shl, bent in MAT:
    ROWS.append([n, L, rast, soda, ks, rnra, shl, f"{bent}".replace(".", ",")])
    sR += rast; sS += soda; sN += rnra; sSh += shl; sB += bent
ROWS.append(["ИТОГО", "4 778", int(sR), int(sS), 0, int(sN), int(sSh), f"{sB:.1f}".replace(".", ",")])
tbl("3", "Потребность в растворе и объём отходов", ROWS,
    [1.2, 2.2, 2.2, 1.8, 2.0, 1.8, 2.0, 2.3],
    right=(1, 2, 3, 4, 5, 6, 7), center=(0,), size=8)

# ==================== 3 ТЕХПАРАМЕТРЫ ====================
h1("3 Технические параметры")
tbl("4", "Параметры перехода", [
 ["Параметр", "Значение"],
 ["Способ", "ГНБ, закрытый переход"],
 ["Труб в скважине", "2 (основная + резервная), один проход"],
 ["Диаметр труб", "110 мм, полиэтилен с сердц. пониженного трения"],
 ["Диаметр скважины", "400 мм"],
 ["Тяговое усилие установки", "не менее 500 кН (50 тс)"],
 ["Соединение труб", "электросварные муфты 63–110 мм"],
 ["Концы труб", "оптические трубопроводные камеры с обеих сторон"],
 ["Протяжка кабеля", "лидер-трос, пневмопрокладка"],
], [8.5, 9.0], size=10)

h2("3.1 Расположение")
dash("под автодорогами — глубина не менее 0,8 м ниже дна кювета;")
dash("вывод труб за насыпь — не менее 1 м от подошвы;")
dash("угол с автодорогами — 90° (не менее 60°);")
dash("угол с трубопроводами — не менее 30°;")
dash("просвет до газопроводов / водопровода / теплосетей — не менее 0,15 м;")
dash("просвет до силовых кабелей до 220 кВ — не менее 0,53 м;")
dash("просвет до кабелей связи — не менее 0,15 м.")

# ==================== 4 УСЛОВИЯ ====================
h1("4 Условия производства")
dash("район I-Г, зона 2 (суровые условия), многолетняя мерзлота;")
dash("температура наиболее холодной пятидневки — минус 40…42 °C;")
dash("основной объём — зимой при автозимнике (ориентир 15.09–25.05);")
dash("доставка: ж/д до ст. Карская, далее автозимник;")
dash("проезд по тундре летом вне зимника не предусмотрен;")
dash("площадки входа/выхода на каждый переход (по ПОС — 16 площадок).")

# ==================== 5 ТЕХНОЛОГИЯ ====================
h1("5 Порядок работ")
h2("5.1 Подготовка")
item("5.1.1", "Площадки входа и выхода.")
item("5.1.2", "Рабочий и приёмный котлованы.")
item("5.1.3", "Монтаж бурового агрегата, заземление, анкеровка.")
item("5.1.4", "Сборка линии перекачки бентонитового раствора.")

h2("5.2 Бурение и протяжка")
item("5.2.1", "Пилотная скважина с контролем траектории.")
item("5.2.2", "Подача раствора, вытеснение грунта.")
item("5.2.3", "Поэтапное расширение до Ø400 мм.")
item("5.2.4", "Калибровка бочкообразным расширителем.")
item("5.2.5", "Протаскивание двух труб Ø110 мм одним пакетом.")
item("5.2.6", "Маркировка концов труб (несмываемая краска / надпилы).")

h2("5.3 Завершение")
item("5.3.1", "Затяжка кабеля в основную трубу.")
item("5.3.2", "Протяжка в резервную трубу.")
item("5.3.3", "Оптические камеры на концах.")
item("5.3.4", "Засыпка, рекультивация, вывоз шлама.")
item("5.3.5", "Исполнительная схема фактической траектории.")

# ==================== 6 МАТЕРИАЛЫ ====================
h1("6 Материалы")
dash("трубы ПЭ Ø110 — поставка по согласованию с генподрядчиком (уточнить в договоре: "
     "чья поставка);")
dash("бентонит, сода, реагенты — субподрядчик;")
dash("электросварные муфты, камеры — субподрядчик;")
dash("кабель ВОЛС в трубу — по графику генподрядчика (затяжка входит в состав ГНБ).")

# ==================== 7 ПРИЁМКА ====================
h1("7. Качество и приёмка")
tbl("5", "Контроль", [
 ["Параметр", "Норма", "Кто", "Документ"],
 ["Траектория пилота", "по проекту ±допуск СП 341", "субподрядчик", "журнал бурения"],
 ["Диаметр скважины", "Ø400 мм", "субподрядчик", "акт скрытых"],
 ["Целостность труб", "без смятий, разрывов", "совместно", "акт протяжки"],
 ["Глубина под дорогой", "≥0,8 м ниже кювета", "субподрядчик", "исполн. схема"],
 ["Маркировка концов", "с обеих сторон", "субподрядчик", "фото + акт"],
 ["Камеры на концах", "установлены, герметичны", "совместно", "акт"],
 ["Шлам вывезен", "площадка чистая", "субподрядчик", "акт вывоза"],
 ["Рекультивация", "по проекту", "субподрядчик", "акт"],
], [4.5, 5.0, 3.0, 4.0], size=8)

body("Переход принимается комиссией генподрядчика. Без исполнительной схемы "
     "фактической оси и актов скрытых работ переход не принимается.", fi=False)

# ==================== 8 ОТ / ЭБ ====================
h1("8 Охрана труда и экология")
dash("работы по наряду-допуску при пересечении действующих газопроводов;")
dash("защита от прорыва раствора на рельеф;")
dash("сбор и вывоз шлама на согласованный полигон;")
dash("при опасности обморожения (МР 2.2.7.2129-06) — работы на открытой территории не ведутся;")
dash("СТО Газпром 2-2.2-1139-2018 — допуск подрядчика.")

# ==================== 9 ТЕХНИКА ====================
h1("9 Техника и персонал")
dash("буровая установка тягой не менее 500 кН;")
dash("система локации / навигации;")
dash("растворный узел, насосы, ёмкости;")
dash("экскаватор / погрузчик для котлованов и шлама;")
dash("бригада с допуском на ГНБ и на работы в охранных зонах МГ;")
dash("временный городок / вахтовый быт — по согласованию с генподрядчиком.")

# ==================== 10 ДОКУМЕНТЫ ====================
h1("10 Документы от субподрядчика")
dash("ППР на ГНБ до начала работ;")
dash("журнал бурения по каждому переходу;")
dash("исполнительная схема фактической траектории;")
dash("акты скрытых работ, акт протяжки труб;")
dash("сертификаты на трубы, муфты, бентонит;")
dash("акт сдачи-приёмки перехода;")
dash("журнал инструктажей, наряды-допуски.")

# ==================== 11 УТОЧНИТЬ ====================
h1("11 Что уточнить до договора")
dash("чья поставка труб Ø110 (генподрядчик или субподрядчик);")
dash("входит ли затяжка ВОЛС-кабеля в цену ГНБ или отдельной строкой;")
dash("площадки / вахта: свои или генподрядчика;")
dash("полигон вывоза шлама;")
dash("фактические длины после выдачи РД (сейчас — ПОС табл. 8.5).")

h1("12 Нормативная база (кратко)")
dash("СП 341.1325800.2017 — прокладка ГНБ;")
dash("СП 36.13330 — магистральные трубопроводы;")
dash("СП 25.13330 — вечномёрзлые грунты;")
dash("ВСН 51-1.15-004-97 — переходы ГНБ под дорогами;")
dash("проект 0441.040.П.8.1/1 2.0004, ПОС табл. 8.5;")
dash("настоящее ТЗ — приложение к договору субподряда.")

d.save(OUT_DOC)
print("DOCX:", OUT_DOC)

# ==================== EXCEL ВЕДОМОСТЬ ====================
wb = Workbook()
ws = wb.active
ws.title = "Ведомость ГНБ"

thin = Border(
    left=Side(style="thin"), right=Side(style="thin"),
    top=Side(style="thin"), bottom=Side(style="thin"),
)
hdr = Font(name="Arial", bold=True, size=11)
cell_f = Font(name="Arial", size=10)
tot_f = Font(name="Arial", bold=True, size=10)
fill = PatternFill("solid", fgColor="D9E2F3")
wrap = Alignment(wrap_text=True, vertical="center")

ws["A1"] = "ВЕДОМОСТЬ ОБЪЁМОВ — ГНБ, этап 8.1.1 ВОЛС Бованенково–Ухта"
ws["A1"].font = Font(name="Arial", bold=True, size=13)
ws.merge_cells("A1:G1")
ws["A2"] = "Источник: ПОС табл. 8.5. В каждой скважине — 2 трубы Ø110 (основная + резервная)."
ws["A2"].font = Font(name="Arial", size=10, italic=True)
ws.merge_cells("A2:G2")

headers = ["№", "Пересекаемая преграда", "Грунт", "Длина участка, м",
           "Длина перехода (бурение), м", "Труб Ø110, м", "Примечание"]
for col, h in enumerate(headers, 1):
    c = ws.cell(3, col, h)
    c.font = hdr; c.fill = fill; c.border = thin; c.alignment = wrap

row = 4
TL = 0
notes_map = {
    5: "РЕКА",
    9: "РЕКА",
    10: "озеро + река",
    11: "озеро + река (макс.)",
    13: "протока",
    17: "РЕКА",
}
for n, pr, layers in DATA:
    L = sum(x[1] for x in layers)
    TL += L
    for i, (g, l) in enumerate(layers):
        vals = [
            n if i == 0 else "",
            pr if i == 0 else "",
            g, l,
            L if i == 0 else "",
            L * 2 if i == 0 else "",
            notes_map.get(n, "") if i == 0 else "",
        ]
        for col, v in enumerate(vals, 1):
            c = ws.cell(row, col, v)
            c.font = cell_f; c.border = thin; c.alignment = wrap
        row += 1

for col, v in enumerate(["", "ИТОГО", "", TL, TL, TL * 2, "17 переходов"], 1):
    c = ws.cell(row, col, v)
    c.font = tot_f; c.border = thin; c.fill = fill

row += 2
ws.cell(row, 1, "СВОДКА").font = hdr
row += 1
summary = [
    ("Число переходов", 17),
    ("Бурение, м", 4778),
    ("Труб Ø110, м (×2)", 9556),
    ("Раствор, м³", 5069),
    ("Бентонит, т", 118.2),
    ("Шлам, м³", 5274),
]
for k, v in summary:
    ws.cell(row, 1, k).font = cell_f
    ws.cell(row, 2, v).font = tot_f
    row += 1

ws.column_dimensions["A"].width = 6
ws.column_dimensions["B"].width = 55
ws.column_dimensions["C"].width = 12
ws.column_dimensions["D"].width = 16
ws.column_dimensions["E"].width = 22
ws.column_dimensions["F"].width = 14
ws.column_dimensions["G"].width = 18
ws.row_dimensions[3].height = 30
ws.freeze_panes = "A4"

# лист по раствору
ws2 = wb.create_sheet("Раствор и шлам")
ws2["A1"] = "Раствор, реагенты, шлам по переходам (ПОС 8.5)"
ws2["A1"].font = Font(name="Arial", bold=True, size=12)
ws2.merge_cells("A1:H1")
h2 = ["№", "Бурение, м", "Раствор, м³", "Сода, кг", "Ксантан, кг", "РНРА, кг", "Шлам, м³", "Бентонит, т"]
for col, h in enumerate(h2, 1):
    c = ws2.cell(3, col, h)
    c.font = hdr; c.fill = fill; c.border = thin
r = 4
for n, L, rast, soda, ks, rnra, shl, bent in MAT:
    for col, v in enumerate([n, L, rast, soda, ks, rnra, shl, bent], 1):
        c = ws2.cell(r, col, v); c.font = cell_f; c.border = thin
    r += 1
for col, v in enumerate(["ИТОГО", 4778, 5069, 1551, 0, 961, 5274, 118.2], 1):
    c = ws2.cell(r, col, v); c.font = tot_f; c.border = thin; c.fill = fill
for col, w in enumerate([6, 12, 12, 10, 12, 10, 12, 12], 1):
    ws2.column_dimensions[chr(64 + col)].width = w

wb.save(OUT_XLS)
print("XLSX:", OUT_XLS)
print(f"CHECK: бурение={TL} м, труб={TL*2} м, переходов={len(DATA)}")
