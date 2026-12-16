# -*- coding: utf-8 -*-
"""Отчёт: субподряд 890 млн, что остаётся нам, хватает ли денег."""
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
F2 = json.load(open(os.path.join(HERE, "_fronts2.json"), encoding="utf-8"))
F3 = json.load(open(os.path.join(HERE, "_fronts3.json"), encoding="utf-8"))
F = json.load(open(os.path.join(HERE, "_fronts.json"), encoding="utf-8"))
T = json.load(open(os.path.join(HERE, "_transh.json"), encoding="utf-8"))
n = lambda v: D(str(v))
Q2 = lambda x: D(x).quantize(D("0.01"))
def money(v, kop=False):
    v = n(v); s = f"{v:,.2f}" if kop else f"{v:,.0f}"
    return s.replace(",", " ").replace(".", ",")
def ml(v):
    return f"{n(v)/D('1000000'):,.1f}".replace(",", " ").replace(".", ",")

PRICE_NO = n(F2["price_no"]); SUB = n(F2["sub"]); AVAIL = n(F2["avail"])
OURS = n(F2["ours"]); NORM = n(T["norm_total"]); SCHEMA = n(T["schema"])
OURS_A = n(T["ours_a"]); CAMP = n(F2["camp"]); CABLE = n(F2["cable"])
PNR = n(F2["pnr"]); SHARED = n(F2["shared"])

def pack(d):
    z = Q2(d * D("0.06")); np_ = Q2((d + z) * D("0.02"))
    return d + z + np_
# наша часть, если траншея НЕ наша
OUR_TOTAL_FIX = pack(CABLE + CAMP + PNR + SHARED)
# наша часть, если траншея на нас по нормам
OUR_TOTAL_NORM = pack(CABLE + CAMP + PNR + SHARED + NORM)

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
            if ri in green: r.font.color.rgb = GREEN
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
r = p.add_run("СУБПОДРЯД 890 МЛН: ЧТО ОСТАЁТСЯ НАМ И ХВАТАЕТ ЛИ ДЕНЕГ")
r.bold = True; r.font.size = Pt(14); r.font.color.rgb = NAVY
p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(0)
r = p.add_run("ГНБ + зимник + рекультивация — субподрядчикам под ключ. "
              "Нам: городок и прокладка кабеля.")
r.bold = True; r.font.size = Pt(10.5)
p = doc.add_paragraph()
r = p.add_run("26.11.2026. Суммы без НДС, если не указано иное.")
r.italic = True; r.font.size = Pt(8.5); r.font.color.rgb = GREY

# ============================================================ 1
H1("1. Короткий ответ")
P("Уложиться можно только при одном условии: траншею роет Игорь по своей схеме колонн, "
  "а не мы по нормам ФЕР. Разница между двумя подходами — 251 млн, и именно она решает исход.",
  bold=True, after=4)

table(["Сценарий", "Нам нужно", "Есть", "Итог"],
      [["Игорь: ГНБ + зимник + рекультивация + траншея по схеме", ml(OUR_TOTAL_FIX + SCHEMA),
        ml(AVAIL), "+" + ml(AVAIL - OUR_TOTAL_FIX - SCHEMA)],
       ["Игорь: всё кроме траншеи, траншея на нас по нормам", ml(OUR_TOTAL_NORM),
        ml(AVAIL), money(AVAIL - OUR_TOTAL_NORM)],
       ["То же, но Асгард забирает 100 млн", ml(OUR_TOTAL_NORM),
        ml(AVAIL - D("100000000")), money(AVAIL - D("100000000") - OUR_TOTAL_NORM)]],
      widths=[9.4, 2.9, 2.5, 3.0], font=8.5, right=(1, 2, 3), red=(1, 2))

P("Проще: при субподряде 890 млн у нас остаётся 446 млн. Городок, кабель, ПНР и общие "
  f"затраты съедают {ml(OUR_TOTAL_FIX)} млн. Свободных денег — "
  f"{ml(AVAIL - OUR_TOTAL_FIX)} млн. Траншея по нормам стоит {ml(NORM)} млн — "
  f"не хватает {ml(OUR_TOTAL_NORM - AVAIL)} млн. Траншея по схеме Игоря стоит {ml(SCHEMA)} млн — "
  f"остаётся {ml(AVAIL - OUR_TOTAL_FIX - SCHEMA)} млн.",
  bold=True, after=4)

# ============================================================ 2
H1("2. Что именно остаётся на нас")
P("Субподрядчики закрывают под ключ, сами себя обеспечивают:", after=3)
table(["Фронт", "По нашей смете", "Игорь платит", "Разница"],
      [["ГНБ (16 переходов, 4 778 м)", ml(F["sub"]["gnb"]), "—", ""],
       ["Зимник (полотно, переправы, съезды)", ml(F["sub"]["winter"]), "—", ""],
       ["Рекультивация 86,5 га", ml(F["sub"]["recult"]), "—", ""],
       ["ИТОГО", ml(n(F["sub"]["total"])), ml(SUB),
        "+" + ml(SUB - n(F["sub"]["total"]))]],
      widths=[8.2, 4.0, 3.4, 2.8], font=9, right=(1, 2, 3), bold=(3,), red=(3,))

P("Нам остаётся:", after=3)
table(["Работа", "Сумма", "Что внутри"],
      [["Прокладка кабеля", ml(CABLE), "Кабель 160,18 км, муфты 81, КИП 528, лента 152 км"],
       ["Городок (ВЗиС)", ml(CAMP), "Блок-контейнеры, сети, проживание и питание 50 чел"],
       ["ПНР", ml(PNR), "Измерения 81 участок + опробование 72 ч"],
       ["Общие затраты", ml(SHARED), "Доставка, связь, охрана, ИД, разрешения, перебазировка"],
       ["ИТОГО прямые", ml(CABLE + CAMP + PNR + SHARED), ""],
       ["С зимним 6 % и непредвиденными 2 %", ml(OUR_TOTAL_FIX), ""]],
      widths=[4.6, 3.0, 10.0], font=8.5, right=(1,), bold=(4, 5,))

P("Общие затраты я поделил с субподрядчиками, раз они себя обеспечивают: доставка и связь — "
  "по численности 50 из 97, охрана 65 %, НВОС 45 %, перебазировка 55 %. Стройконтроль, "
  "лаборатория, исполнительная документация и разрешения — целиком наши.", size=9, after=4)

# ============================================================ 3
H1("3. Главный вопрос: кто роет траншею")
P("Это не мелочь. Траншея — самая дорогая часть проекта, и два подхода дают разницу в 5 раз.",
  bold=True, after=4)

table(["Подход", "Стоимость", "₽/км", "Как считается"],
      [["По нормам ФЕР + ПОС", money(NORM), money(NORM / D("143.3")),
        "Рыхление мерзлоты + роторный траншеекопатель + песок + засыпка + катки"],
       ["По схеме колонн Игоря", money(SCHEMA), money(SCHEMA / D("143.3")),
        "4 бульдозера Б10АМ-болотоход с навесным траншеекопателем, 58 дней"]],
      widths=[4.0, 3.2, 2.4, 8.4], font=8.5, right=(1, 2))

P("Разница 251 млн складывается из четырёх строк:", after=3)
table(["Что", "По нормам", "По схеме", "Экономия"],
      [["Рыхление мерзлоты клин-молотом", "105,6 млн", "нет", "105,6"],
       ["Песчаная постель (НР 141 %)", "112,7 млн", "просеянный грунт 12,0 млн", "100,7"],
       ["Перевозка песка 55 680 т на 40 км", "27,8 млн", "нет", "27,8"],
       ["Траншеекопатель, катки, самосвалы", "48,4 млн", "бульдозер с навесным", "31,0"],
       ["Просеивание грунта", "нет", "12,0 млн", "−12,0"],
       ["ИТОГО", "", "", "251,2"]],
      widths=[7.0, 3.6, 5.0, 2.8], font=8.5, right=(1, 2, 3), bold=(5,))

H1("Но здесь два риска")
P("Первый: песок против просеянного грунта.", bold=True, after=2)
P("ПОС п. 8.5.2 прямо пишет: «устройство песчаной постели 10 см и присыпки 10 см». "
  "В схеме колонн — «постель из просеянной земли». Это разные вещи. Песок фильтрует воду "
  "и не пучинится. Просеянный грунт в мерзлоте при оттаивании даст просадку, кабель ляжет "
  "с изломом. Приёмка такое не пропустит без согласованного изменения проекта.", after=3)
P("Второй: темп.", bold=True, after=2)
P("В схеме 143 км за 58 дней двумя колоннами — это 1,24 км в сутки на колонну. ПОС указывает "
  "промерзание до 1 м и рыхление клин-молотом. Бульдозер с навесным траншеекопателем по "
  "мерзлоте идёт с темпом 0,4–0,6 км в сутки. То есть либо у Игоря лёгкий грунт, либо "
  "сроки нереальны и он заложит простой.", size=9, after=4)

P("Вопрос Игорю, который надо задать до подписания: пришли лист проекта, где песок заменён "
  "на просеянный грунт, и график с фактическим темпом по мёрзлому грунту. Без этого "
  "экономия 251 млн — не экономия, а перенос риска на нас.", bold=True, color=RED, after=4)

# ============================================================ 4
H1("4. Что значит коэффициент 0,74")
P("Ты посчитал верно: 1 630 / 2 266 = 0,72. Но есть нюанс, который ломает арифметику.", after=4)
table(["", "С НДС", "Без НДС"],
      [["КП № 11/402", "2 265 956 740", money(n("1857341590.16"))],
       ["Согласовано заказчиком", "1 630 000 000", money(PRICE_NO)],
       ["Срезано", "636 млн (28 %)", ml(n("1857341590.16") - PRICE_NO)]],
      widths=[7.0, 5.4, 5.2], font=9, right=(1, 2))

P("Проблема в том, что 890 млн субподряда — это фикс. Если вы уже ударили по рукам с субами, "
  "срезать их на 28 % нельзя. Значит вся срезка ложится на нашу часть.", after=3)
table(["", "Сумма", "Комментарий"],
      [["Если бы всё срезалось пропорционально", ml(OUR_TOTAL_FIX * D("0.7195")), "наша часть × 0,72"],
       ["А она на самом деле", ml(OUR_TOTAL_FIX), "890 млн не срезаются"],
       ["Мы теряем из-за фикса субподряда", ml(OUR_TOTAL_FIX - OUR_TOTAL_FIX * D("0.7195")), ""]],
      widths=[8.4, 3.4, 5.8], font=9, right=(1,), bold=(2,), red=(2,))

P(f"Отсюда практический вывод: скидка Асгарду 100 млн при фиксированном субподряде 890 млн "
  f"съедает {ml(AVAIL - OUR_TOTAL_FIX - SCHEMA)} млн свободных денег почти целиком. "
  f"С траншеей по схеме остаётся {ml(AVAIL - OUR_TOTAL_FIX - SCHEMA)} млн — минус 100 млн "
  f"уводит в минус {ml(abs(AVAIL - D('100000000') - OUR_TOTAL_FIX - SCHEMA))} млн. "
  f"Скидку можно давать только если субподряд сбит.", bold=True, color=RED, after=4)

# ============================================================ 5
H1("5. Все сценарии")
rows = [
    ["База: субы 890, траншея у Игоря по схеме", ml(AVAIL), ml(OUR_TOTAL_FIX + SCHEMA),
     "+" + ml(AVAIL - OUR_TOTAL_FIX - SCHEMA)],
    ["То же, но Асгард забирает 100 млн", ml(AVAIL - D("100000000")), ml(OUR_TOTAL_FIX + SCHEMA),
     money(AVAIL - D("100000000") - OUR_TOTAL_FIX - SCHEMA)],
    ["Субы 890, траншея на нас по нормам", ml(AVAIL), ml(OUR_TOTAL_NORM),
     money(AVAIL - OUR_TOTAL_NORM)],
    ["То же + Асгард 100 млн", ml(AVAIL - D("100000000")), ml(OUR_TOTAL_NORM),
     money(AVAIL - D("100000000") - OUR_TOTAL_NORM)],
    ["Субы по нашей смете (370,8), траншея на нас", ml(PRICE_NO - n(T["diff"]) * 0 - n(F2["sub_est"])),
     ml(OUR_TOTAL_NORM), "+" + ml(PRICE_NO - n(F2["sub_est"]) - OUR_TOTAL_NORM)],
    ["Субы по смете + Асгард 100 млн", ml(PRICE_NO - n(F2["sub_est"]) - D("100000000")),
     ml(OUR_TOTAL_NORM), "+" + ml(PRICE_NO - n(F2["sub_est"]) - D("100000000") - OUR_TOTAL_NORM)],
]
table(["Сценарий", "Есть", "Надо", "Итог"], rows,
      widths=[9.0, 2.6, 2.6, 2.8], font=8.5, right=(1, 2, 3),
      red=(0, 1, 2, 3), green=(4, 5))

P("Зелёные строки — единственные, где сделка работает: субподряд по нашей смете 370,8 млн "
  "вместо 890 млн. Тогда хватает на всё, включая траншею по нормам и скидку Асгарду.",
  bold=True, color=GREEN, after=4)

# ============================================================ 6
H1("6. Что делать")
T_("Дожать субподряд. 890 млн за ГНБ, зимник и рекультивацию — это 2,4 раза выше сметы. "
   "Даже 600 млн уже переворачивают сделку в плюс.", 9.5)
T_("Не отдавать траншею, не увидев листа проекта с заменой песка на просеянный грунт. "
   "Иначе приёмка встанет, а переделывать за свой счёт.", 9.5)
T_("Требовать график с темпом по мёрзлому грунту. 1,24 км/сутки на колонну в мерзлоте — "
   "это заявка, а не расчёт.", 9.5)
T_("Не давать скидку 100 млн, пока субподряд не сбит. При 890 млн скидка уводит в минус.", 9.5)
T_("Зафиксировать в договоре, что зимнее удорожание и содержание зимника — зона субподрядчика, "
   "а не наша. Иначе через 2 сезона придут за доплатой.", 9.5)

p = doc.add_paragraph(); p.paragraph_format.space_before = Pt(6)
r = p.add_run("Источники: наша смета по ФЕР-2020 (21 позиция, 570,8 млн СМР); ПОС 242 стр.; "
              "Схема движения колонн (PDF); Сводная ресурсы ГПР2; КП № 11/402. "
              "Индексы Минстроя I кв. 2026: ОЗП 110,42, ЭМ 21,52, МАТ 12,11. "
              "Топливо 78 ₽/л, аренда по рынку ЯНАО 2027.")
r.italic = True; r.font.size = Pt(7.5); r.font.color.rgb = GREY

out = os.path.join(OUT, "11_Субподряд_890_что_остается_нам.docx")
doc.save(out)
print("DOCX:", out, "| таблиц:", len(doc.tables))
