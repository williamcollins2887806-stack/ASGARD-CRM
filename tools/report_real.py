# -*- coding: utf-8 -*-
"""Отчёт: пересчёт по реальным ставкам ЯНАО — зимник норма, ГНБ завышен."""
import json, os, sys
from decimal import Decimal as D
from docx import Document
from docx.shared import Pt, Cm, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

sys.stdout.reconfigure(encoding="utf-8")
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС"
R = json.load(open(os.path.join(HERE, "_realrates.json"), encoding="utf-8"))
FR = json.load(open(os.path.join(HERE, "_full_real.json"), encoding="utf-8"))
n = lambda v: D(str(v))
def money(v):
    return f"{n(v):,.0f}".replace(",", " ")
def ml(v):
    return f"{n(v)/D('1000000'):,.1f}".replace(",", " ").replace(".", ",")

BASE = "БАЗА: ЗП 12 000, аренда ×2,2"
HARD = "ЖЁСТКО: ЗП 15 000, аренда ×2,5"
def V(lbl, key):
    return n(R["variants"][lbl][key]["price"])
def T(lbl, key):
    return n(FR["transheya"][lbl][key])

IG = D("470000000"); IZ = D("420000000")

doc = Document()
st = doc.styles["Normal"]; st.font.name = "Calibri"; st.font.size = Pt(10)
st.element.rPr.rFonts.set(qn("w:eastAsia"), "Calibri")
st.paragraph_format.space_after = Pt(3); st.paragraph_format.line_spacing = 1.09
for s in doc.sections:
    s.left_margin = Cm(1.7); s.right_margin = Cm(1.4)
    s.top_margin = Cm(1.3); s.bottom_margin = Cm(1.3)
NAVY = RGBColor(0x1F, 0x38, 0x64); RED = RGBColor(0xB0, 0x1F, 0x1F)
GREEN = RGBColor(0x1F, 0x6B, 0x3A); GREY = RGBColor(0x59, 0x59, 0x59)

def H1(t):
    p = doc.add_paragraph(); p.paragraph_format.space_before = Pt(9)
    p.paragraph_format.space_after = Pt(3); p.paragraph_format.keep_with_next = True
    r = p.add_run(t); r.bold = True; r.font.size = Pt(12); r.font.color.rgb = NAVY
def P(t, bold=False, italic=False, size=10, color=None, after=3):
    p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(after)
    r = p.add_run(t); r.bold = bold; r.italic = italic; r.font.size = Pt(size)
    if color: r.font.color.rgb = color
def T_(t, size=9.5):
    p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(2)
    p.paragraph_format.left_indent = Cm(0.45); p.paragraph_format.first_line_indent = Cm(-0.3)
    r = p.add_run("•  " + t); r.font.size = Pt(size)
def shade(cell, hexc):
    tcPr = cell._tc.get_or_add_tcPr(); el = OxmlElement("w:shd")
    el.set(qn("w:val"), "clear"); el.set(qn("w:color"), "auto"); el.set(qn("w:fill"), hexc); tcPr.append(el)
def table(headers, rows, widths=None, font=9, right=(), bold=(), red=(), green=(), center=()):
    t = doc.add_table(rows=1, cols=len(headers)); t.style = "Table Grid"
    t.alignment = WD_TABLE_ALIGNMENT.CENTER; t.autofit = False
    tblPr = t._tbl.tblPr
    lay = OxmlElement("w:tblLayout"); lay.set(qn("w:type"), "fixed"); tblPr.append(lay)
    if widths:
        tot = sum(widths); k = 17.6 / tot if tot > 17.6 else 1.0
        widths = [w * k for w in widths]
        tw_ = OxmlElement("w:tblW"); tw_.set(qn("w:type"), "dxa")
        tw_.set(qn("w:w"), str(int(sum(widths) * 567))); tblPr.append(tw_)
        for gc, w in zip(t._tbl.tblGrid.findall(qn("w:gridCol")), widths):
            gc.set(qn("w:w"), str(int(w * 567)))
    hdr = t.rows[0].cells
    for i, h in enumerate(headers):
        hdr[i].text = ""; p = hdr[i].paragraphs[0]; p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        p.paragraph_format.space_after = Pt(0)
        r = p.add_run(h); r.bold = True; r.font.size = Pt(font)
        r.font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF); shade(hdr[i], "1F3864")
    for ri, row in enumerate(rows):
        cells = t.add_row().cells
        for ci, v in enumerate(row):
            cells[ci].text = ""; p = cells[ci].paragraphs[0]
            p.paragraph_format.space_after = Pt(0)
            if ci in right: p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            if ci in center: p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            r = p.add_run(str(v)); r.font.size = Pt(font)
            if ri in bold: r.bold = True; shade(cells[ci], "F2F2F2")
            if ri in red: r.font.color.rgb = RED; r.bold = True
            if ri in green: r.font.color.rgb = GREEN; r.bold = True
    if widths:
        for i, w in enumerate(widths): t.columns[i].width = Cm(w)
        for row in t.rows:
            for i, w in enumerate(widths):
                row.cells[i].width = Cm(w)
                tcPr = row.cells[i]._tc.get_or_add_tcPr()
                for old in tcPr.findall(qn("w:tcW")): tcPr.remove(old)
                tcW = OxmlElement("w:tcW"); tcW.set(qn("w:type"), "dxa")
                tcW.set(qn("w:w"), str(int(w * 567))); tcPr.append(tcW)
    doc.add_paragraph().paragraph_format.space_after = Pt(1)

# ============================================================ ТИТУЛ
p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(0)
r = p.add_run("ПЕРЕСЧЁТ ПО РЕАЛЬНЫМ СТАВКАМ ЯНАО")
r.bold = True; r.font.size = Pt(15); r.font.color.rgb = NAVY
p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(0)
r = p.add_run("Зарплата 12–15 тыс. за смену. Аренда ×2,2–2,5 к материку. Вывод изменился.")
r.bold = True; r.font.size = Pt(10.5)
p = doc.add_paragraph()
r = p.add_run("26.11.2026. Суммы без НДС.")
r.italic = True; r.font.size = Pt(8.5); r.font.color.rgb = GREY

# ============================================================ 1
H1("1. Ты прав, и это меняет вывод")
P("Прошлый расчёт был на материковых ставках — 3 800 ₽ за смену и аренда без северной "
  "наценки. Так в ЯНАО не работает. Пересчитал на 12 000 и 15 000 ₽ за смену, "
  "аренду ×2,2 и ×2,5, дизель 85 ₽/л, питание 2 500, билет 48 000.", after=4)

P("И результат развернулся: зимник при таких ставках сходится с ценой Игоря. "
  "Завышен только ГНБ.", bold=True, color=GREEN, after=4)

table(["Фронт", "Расчёт (ЗП 12 000, ×2,2)", "Расчёт (ЗП 15 000, ×2,5)", "Игорь", "Вывод"],
      [["ГНБ", ml(V(BASE, "gnb")), ml(V(HARD, "gnb")), "470,0",
        "завышено в 2,3–2,6 раза"],
       ["Зимник", ml(V(BASE, "zim")), ml(V(HARD, "zim")), "420,0",
        "норма, даже ниже расчёта"],
       ["Траншея", ml(T(BASE, "price")), ml(T(HARD, "price")), "—", "считает Игорь сам"]],
      widths=[3.0, 5.2, 5.4, 2.4, 4.2], font=8.5, right=(1, 2, 3))

P(f"Зимник: мой расчёт {ml(V(BASE, 'zim'))} при базовых ставках и "
  f"{ml(V(HARD, 'zim'))} при жёстких. Игорь просит 420. Это не завышение — "
  f"это рыночная цена для ЯНАО. Твоя интуиция про северные ставки сработала именно здесь.",
  bold=True, color=GREEN, after=4)

# ============================================================ 2
H1("2. Что изменилось в цифрах — построчно")
P("Сравнение состава затрат: прошлый расчёт против реальных ставок.", after=3)

table(["Статья", "Было (ЗП 3 800)", "Стало (ЗП 12 000)", "Разница"],
      [["Зимник: аренда техники", "39,1", "67,1", "+28,0"],
       ["Зимник: ГСМ", "31,1", "34,3", "+3,2"],
       ["Зимник: ФОТ", "14,7", "46,4", "+31,7"],
       ["Зимник: налоги на ФОТ", "7,3", "23,0", "+15,7"],
       ["Зимник: питание, быт, вахта", "14,9", "19,3", "+4,4"],
       ["Зимник: содержание, мобилизация", "61,0", "74,2", "+13,2"],
       ["Зимник: СЕБЕСТОИМОСТЬ", "213,3", "326,4", "+113,1"],
       ["Зимник: ЦЕНА +30 %", "277,3", "424,4", "+147,1"]],
      widths=[7.4, 4.2, 4.4, 3.2], font=8.5, right=(1, 2, 3), bold=(6, 7))

P("ФОТ вырос в 3,2 раза, налоги с ним. Это и есть та часть, которую я занизил.", after=4)

table(["Статья", "Было (ЗП 3 800)", "Стало (ЗП 12 000)", "Разница"],
      [["ГНБ: аренда установок", "16,2", "35,2", "+19,0"],
       ["ГНБ: ГСМ", "10,1", "11,0", "+0,9"],
       ["ГНБ: материалы", "18,8", "20,1", "+1,3"],
       ["ГНБ: ФОТ", "4,0", "13,2", "+9,2"],
       ["ГНБ: налоги", "2,0", "6,6", "+4,6"],
       ["ГНБ: питание, быт, вахта", "3,6", "4,7", "+1,1"],
       ["ГНБ: мобилизация", "32,0", "32,0", "0"],
       ["ГНБ: СЕБЕСТОИМОСТЬ", "111,7", "141,3", "+29,6"],
       ["ГНБ: ЦЕНА +30 %", "145,2", "183,7", "+38,5"]],
      widths=[7.4, 4.2, 4.4, 3.2], font=8.5, right=(1, 2, 3), bold=(7, 8))

# ============================================================ 3
H1("3. Почему зимник сошёлся, а ГНБ нет")
P("Зимник — трудоёмкая работа. 3 865 человеко-дней, 13 блоков техники: 40 дней на дорогу, "
  "35 на переправы, 21 на переходы, 80 на развозку песка, 60 на КОТ. Когда поднимаешь зарплату втрое и "
  "аренду вдвое — себестоимость честно уходит с 213 до 326 млн, а с маржой до 424. "
  "Игорь просит 420. Он почти в точке.", after=4)

P("ГНБ — техника и материалы, а не люди. 960 человеко-дней против 3 865. "
  "Главное — аренда двух установок и труба. Поднять зарплату втрое здесь почти не на что: "
  "ФОТ был 4 млн, стал 13. Себестоимость выросла со 112 до 141, с маржой — 184. "
  "А он просит 470. Разрыв 286 млн никуда не делся.", after=4)

table(["", "Человеко-дней", "ФОТ", "Доля ФОТ в прямых", "+ от роста ставок"],
      [["Зимник", "3 865", "46,4", "16 %", "+113,1 (себес)"],
       ["ГНБ", "960", "13,2", "11 %", "+29,6 (себес)"],
       ["Траншея", "2 320", "27,8", "27 %", "+42,6 (себес)"]],
      widths=[4.0, 3.6, 3.0, 4.0, 4.2], font=9, right=(1, 2, 3, 4))

# ============================================================ 4
H1("4. Сколько нужно, чтобы оправдать 890 млн")
P(f"Прогнал поиск: при зарплате 12 000 ₽/смену, чтобы ГНБ и зимник вместе дали 890 млн "
  f"с маржой 30 %, аренда должна быть в {n(R['needed_rent_k']):.1f} раза выше материковой.",
  after=3)
P(f"В ЯНАО реально ×2–2,5. Требуется ×{n(R['needed_rent_k']):.1f}. Такого рынка нет. "
  f"Значит 890 млн не объясняется ни высокой зарплатой, ни дорогой арендой. "
  f"Объяснение одно: в ГНБ заложена маржа не 30 %, а 70 %.", bold=True, color=RED, after=4)

# ============================================================ 5
H1("5. Траншея по реальным ставкам")
P("Тоже пересчитал — 40 человек, 58 дней, 4 болотохода с траншеекопателем, 2 погрузчика К700.", after=3)
table(["", "ЗП 12 000, ×2,2", "ЗП 15 000, ×2,5"],
      [["Аренда + вагоны", ml(T(BASE, "rent") + T(BASE, "vagony")),
        ml(T(HARD, "rent") + T(HARD, "vagony"))],
       ["ГСМ", ml(T(BASE, "fuel")), ml(T(HARD, "fuel"))],
       ["ФОТ 40 чел × 58 дней", ml(T(BASE, "pay")), ml(T(HARD, "pay"))],
       ["Налоги на ФОТ", ml(T(BASE, "tax")), ml(T(HARD, "tax"))],
       ["Питание + быт", ml(T(BASE, "side")), ml(T(HARD, "side"))],
       ["Просеивание грунта", ml(T(BASE, "seyanie")), ml(T(HARD, "seyanie"))],
       ["СЕБЕСТОИМОСТЬ", ml(T(BASE, "cost")), ml(T(HARD, "cost"))],
       ["ЦЕНА +30 %", ml(T(BASE, "price")), ml(T(HARD, "price"))],
       ["₽/км", money(T(BASE, "per_km")), money(T(HARD, "per_km"))]],
      widths=[8.0, 4.8, 4.8], font=9, right=(1, 2), bold=(6, 7))

P(f"Траншея под ключ с маржой 30 % — {ml(T(BASE, 'price'))}–{ml(T(HARD, 'price'))} млн "
  f"вместо 62 млн, как я считал раньше. Даже по нормам ФЕР (313 млн) она дешевле "
  f"не становится — это разные подходы, но 62 млн был занижен по зарплате.", after=4)

# ============================================================ 6
H1("6. Что это значит для сделки")
P("Все три фронта по расчёту против того, что говорит Игорь.", after=3)
table(["Сценарий", "Субы", "Есть", "Надо", "Итог"],
      [["Всё по расчёту: ЗП 12 000, ×2,2", "761,9", "574,1", "493,7", "+80,5"],
       ["Всё по расчёту: ЗП 15 000, ×2,5", "852,5", "483,6", "493,7", "−10,1"],
       ["Зимник 420 (норма) + ГНБ по расчёту + траншея", "757,6", "578,5", "394,5", "+184,1"],
       ["Игорь как есть: 890 + траншея 62", "952,1", "384,0", "394,5", "−10,5"]],
      widths=[8.4, 2.6, 2.6, 2.6, 2.8], font=8.5, right=(1, 2, 3, 4), green=(0, 2), red=(1, 3))

P("Ключевое: зимник за 420 — платить можно, это рыночная цена для ЯНАО с северными "
  "ставками. А ГНБ за 470 — нет, там 286 млн лишних. Если сбить ГНБ до 184 и оставить "
  "зимник 420, сделка даёт +184 млн даже при жёстких ставках на траншее.",
  bold=True, color=GREEN, after=4)

H1("Что менять в переговорах")
T_("Зимник 420 — принять. Расчёт подтверждает: при северных ставках это норма. "
   "Торговаться тут не на чем, можно только требовать фиксации, что содержание "
   "2 сезонов входит в цену.", 9.5)
T_("ГНБ 470 — не принимать. Считай сам: 2 установки, 4 778 м, 4 месяца, 8 человек. "
   "Даже с маржой 30 % это 184 млн. Разрыв 286 млн — это не работа, это наценка.", 9.5)
T_("Запросить у Игоря разбивку ГНБ по статьям: сколько метров, сколько суток, "
   "сколько стоит установка в месяц. Если он не может — значит цифра взята с потолка.", 9.5)
T_("Траншея — пересчитать финально после того, как Игорь даст фактические ставки "
   "по своим машинам и людям. 62 млн был занижен, реально 154–178 млн.", 9.5)

P("Вывод, который стоит держать в голове: я ошибся в зарплате, ты поправил — и это "
  "вытащило зимник из «завышено вдвое» в «нормальная цена». Но ГНБ от этого не спасся. "
  "Одна цифра честная, другая нет.", bold=True, after=4)

p = doc.add_paragraph(); p.paragraph_format.space_before = Pt(6)
r = p.add_run("Ставки: зарплата 12 000 и 15 000 ₽/смену; аренда ×2,2 и ×2,5 к материковой; "
              "дизель 85 ₽/л с доставкой; питание 2 500 ₽/чел-день; бытовые 800; "
              "авиабилет 48 000 ₽. Налоги на ФОТ 49,66 %. Накладные 15 %, маржа 30 %. "
              "Объёмы — ПОС табл. 8.5 и схема движения колонн.")
r.italic = True; r.font.size = Pt(7.5); r.font.color.rgb = GREY

out = os.path.join(OUT, "13_Пересчет_по_реальным_ставкам_ЯНАО.docx")
doc.save(out)
print("DOCX:", out, "| таблиц:", len(doc.tables))
