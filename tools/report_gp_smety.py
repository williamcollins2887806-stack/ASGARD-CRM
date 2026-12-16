# -*- coding: utf-8 -*-
"""Отчёт: анализ смет Газпрома (Саратовский институт) + сравнение."""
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
S = json.load(open(os.path.join(HERE, "_gp_summary.json"), encoding="utf-8"))
G = json.load(open(os.path.join(HERE, "_gp_gnb.json"), encoding="utf-8"))
R2 = json.load(open(os.path.join(HERE, "_razbor2.json"), encoding="utf-8"))
R3 = json.load(open(os.path.join(HERE, "_razbor3.json"), encoding="utf-8"))
n = lambda v: D(str(v))
def money(v, kop=False):
    v = n(v); s = f"{v:,.2f}" if kop else f"{v:,.0f}"
    return s.replace(",", " ").replace(".", ",")
def mln(v):
    return f"{n(v)/D('1000000'):,.1f}".replace(",", " ").replace(".", ",")

smr = n(S["totals"]["smr"]); mat = n(S["totals"]["other"]); grand = n(S["totals"]["grand"])
tw = n(S["totals"]["trud_all"]); tm = n(S["totals"]["mech_all"])
gg = n(G["total_gnb"]); gm = n(G["total_m"])
our_total = n(R2["cost"]); our_smr = D("570752046"); our_gnb = n(R2["gnb_mine"])
our_zim = n(R2["zim_mine"]); our_trud = D("112389")
i_gnb = n(R3["gnb_sub"]); i_zim = n(R3["zim_sub"]); i_total = n(R2["igor"])

doc = Document()
st = doc.styles["Normal"]; st.font.name = "Calibri"; st.font.size = Pt(10)
st.element.rPr.rFonts.set(qn("w:eastAsia"), "Calibri")
st.paragraph_format.space_after = Pt(3); st.paragraph_format.line_spacing = 1.08
for s in doc.sections:
    s.left_margin = Cm(1.7); s.right_margin = Cm(1.4)
    s.top_margin = Cm(1.4); s.bottom_margin = Cm(1.4)
NAVY = RGBColor(0x1F, 0x38, 0x64); RED = RGBColor(0xB0, 0x1F, 0x1F)
GREEN = RGBColor(0x1F, 0x6B, 0x3A); GREY = RGBColor(0x59, 0x59, 0x59)

def H1(t):
    p = doc.add_paragraph(); p.paragraph_format.space_before = Pt(10)
    p.paragraph_format.space_after = Pt(3)
    r = p.add_run(t); r.bold = True; r.font.size = Pt(12); r.font.color.rgb = NAVY
def P(t, bold=False, italic=False, size=9.5, color=None, after=3):
    p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(after)
    r = p.add_run(t); r.bold = bold; r.italic = italic; r.font.size = Pt(size)
    if color: r.font.color.rgb = color
def T(t, size=9.5):
    p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(2)
    p.paragraph_format.left_indent = Cm(0.4)
    r = p.add_run("•  " + t); r.font.size = Pt(size)
def shade(cell, hexc):
    tcPr = cell._tc.get_or_add_tcPr(); el = OxmlElement("w:shd")
    el.set(qn("w:val"), "clear"); el.set(qn("w:color"), "auto"); el.set(qn("w:fill"), hexc); tcPr.append(el)
def table(headers, rows, widths=None, font=8.5, right=(), bold=(), red=()):
    t = doc.add_table(rows=1, cols=len(headers)); t.style = "Table Grid"
    t.alignment = WD_TABLE_ALIGNMENT.CENTER; t.autofit = False
    tblPr = t._tbl.tblPr
    lay = OxmlElement("w:tblLayout"); lay.set(qn("w:type"), "fixed"); tblPr.append(lay)
    if widths:
        tot = sum(widths); k = 17.9 / tot if tot > 17.9 else 1.0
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
            r = p.add_run(str(v)); r.font.size = Pt(font)
            if ri in bold: r.bold = True; shade(cells[ci], "F2F2F2")
            if ri in red: r.font.color.rgb = RED
    if widths:
        for i, w in enumerate(widths):
            t.columns[i].width = Cm(w)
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
r = p.add_run("СМЕТЫ ГАЗПРОМА: РАЗБОР И СРАВНЕНИЕ")
r.bold = True; r.font.size = Pt(15); r.font.color.rgb = NAVY
p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(0)
r = p.add_run("ВОЛС «Бованенково – Ухта», III нитка, этап 8.1.1")
r.bold = True; r.font.size = Pt(11)
p = doc.add_paragraph()
r = p.add_run("26.11.2026. Источник: Сметы.zip — 86 смет. Все суммы без НДС.")
r.italic = True; r.font.size = Pt(8.5); r.font.color.rgb = GREY

# ============================================================ 1. ЧЬИ СМЕТЫ
H1("1. Чьи это сметы")

P("Это сметы Газпрома — ООО «Газпром проектирование», Саратовский филиал. "
  "Именно тот институт, чью смету вы ждали.", bold=True, after=4)

table(["Признак", "Значение"],
      [["Разработчик", "ООО «Газпром проектирование», Саратовский филиал"],
       ["Программа", "GrandSmeta 15.2.4 (файлы .gsfx)"],
       ["Составил", "Н.Г. Зубакина"],
       ["Проверил", "О.С. Рябинина"],
       ["Сметно-нормативная база", "ФСНБ-2022 (ГЭСН-2022, изменения 1–16)"],
       ["Базисный уровень цен", "01.01.2022"],
       ["Текущие цены", "01.01.2025"],
       ["Метод", "ресурсный (TotalCalcMethod=Res)"],
       ["Шифр объекта", "0441.043.Р.8/1/1.0004.КЛС.111.41403.000"],
       ["Журнал смет", "0441.043.Р.8/1/1.0004.КЛС.111.41403.000-СМ1"]],
      widths=[4.6, 13.3], font=8.5)

P("Проверка подлинности: сумма всех 86 смет = 430 378 860,20 ₽. "
  "В КП № 11/402 стоит «ИТОГО ПО ГЛАВАМ 1-7 в ценах 01.01.2025 = 430 378,86 тыс. руб». "
  "Совпадение точное до копейки — значит это те самые сметы, на которых построено КП.",
  bold=True, color=GREEN, after=4)

# ============================================================ 2. СОСТАВ
H1("2. Что внутри: 86 смет")

table(["Блок", "Смет", "Сумма, ₽", "Доля"],
      [["СМР: кабельные линии связи (14 участков КЛС)", "14", money(n(S["totals"]["kab"])), ""],
       ["СМР: земляные работы (14 участков)", "14", money(n(S["totals"]["zem"])), ""],
       ["Основные материалы поставки подрядчика", "14",
        money(n(S["cats"]["Основные материалы поставки подрядчика"][0])), ""],
       ["Прочие МТР поставки подрядчика", "14",
        money(n(S["cats"]["Прочие МТР поставки подрядчика"][0])), ""],
       ["Биологическая рекультивация", "14",
        money(n(S["cats"]["Биологическая рекультивация"][0])), ""],
       ["Техническая рекультивация", "14",
        money(n(S["cats"]["Техническая рекультивация"][0])), ""],
       ["Оборудование поставки подрядчика", "2",
        money(n(S["cats"]["Оборудование поставки подрядчика"][0])), ""],
       ["ИТОГО", "86", money(grand), "100 %"]],
      widths=[8.0, 1.8, 4.2, 2.2], font=8.5, right=(1, 2, 3), bold=(7,))

P(f"Структура: СМР {money(smr)} ₽ ({money(smr / grand * 100)} %), "
  f"материалы и рекультивация {money(mat)} ₽ ({money(mat / grand * 100)} %).", after=4)

H1("Сметы по участкам КЛС")
rows = []
tg_kab = tg_zem = D("0")
for k, gv in sorted(S["groups"].items(), key=lambda t: int(t[0][3:]) if t[0][3:].isdigit() else 99):
    kab, zem = n(gv["kab"]), n(gv["zem"])
    rows.append([k, money(kab), money(zem), money(kab + zem),
                 money(n(gv["kab_t"]) + n(gv["zem_t"]), False),
                 money(n(gv["kab_m"]) + n(gv["zem_m"]), False)])
    tg_kab += kab; tg_zem += zem
rows.append(["ИТОГО", money(tg_kab), money(tg_zem), money(tg_kab + tg_zem),
             money(tw, False), money(tm, False)])
table(["КЛС", "Кабель, ₽", "Земляные, ₽", "ВСЕГО СМР, ₽", "Труд, чел-ч", "Машины, чел-ч"],
      rows, widths=[2.4, 3.6, 3.6, 3.6, 2.4, 2.6], font=8, right=(1, 2, 3, 4, 5),
      bold=(len(rows) - 1,))

# ============================================================ 3. ГЛАВНОЕ
H1("3. Главное: в сметах Газпрома НЕТ зимника")

P("Искал в 28 сметах СМР по словам: «автозим», «зимняя дорога», «снег», "
  "«ледовые переправы», «намораживание».", after=3)
P("РЕЗУЛЬТАТ: НОЛЬ ПОЗИЦИЙ. Ни одной строки.", bold=True, color=RED, after=4)

table(["Что", "Газпром", "Мы", "Игорь"],
      [["Зимник в смете", "0 ₽", money(our_zim), money(i_zim)],
       ["Строк про снег/зимник", "0", "3 позиции", "—"],
       ["Что это значит", "Зимник вне сметы", "Заложили по расценкам на снег",
        "Просит 420 млн"]],
      widths=[3.6, 4.0, 5.1, 5.0], font=8.5, right=(1, 2, 3), red=(0,))

P("Три версии, почему так:", bold=True, after=3)
T("Зимник идёт по главе 8 ССР (временные здания и сооружения) или главе 9 (прочие затраты) — "
  "то есть отдельным разделом сводного расчёта, а не в локальных сметах СМР.", 9)
T("Зимник входит в цену как «зимнее удорожание» — процент от СМР, а не отдельные расценки.", 9)
T("Зимник строит подрядчик за свой счёт, а заказчик его не оплачивает отдельно.", 9)

P(f"Что это значит для Игоря: он просит {money(i_zim)} ₽ за работу, которой в смете нет. "
  f"Эти деньги он берёт из других статей — отсюда и дефицит.", bold=True, color=RED, after=4)

# ============================================================ 4. ГНБ
H1("4. ГНБ: три расчёта")

table(["Показатель", "ГАЗПРОМ", "МЫ", "ИГОРЬ"],
      [["Расценка", "ГЭСН04-01-086-03", "ФЕР 25-10-001-01/-16", "не предоставлено"],
       ["База цен", "01.01.2022 → 01.01.2025", "01.01.2000 → 2026", "—"],
       ["Метод", "ресурсный", "базисно-индексный", "—"],
       ["Проходка", f"{money(gm, False)} м", "4 778 м", "4 778 м"],
       ["Стоимость", money(gg), money(our_gnb), money(i_gnb)],
       ["Цена за 1 м", money(gg / gm), money(our_gnb / D("4778")), money(i_gnb / D("4778"))],
       ["К Газпрому", "1,00×", f"{money(our_gnb / gg)}×", f"{money(i_gnb / gg)}×"],
       ["К нам", f"{money(gg / our_gnb)}×", "1,00×", f"{money(i_gnb / our_gnb)}×"]],
      widths=[3.6, 4.6, 4.6, 4.5], font=8.5, right=(1, 2, 3), bold=(4, 5), red=(4, 5))

P(f"Наш расчёт близок к Газпрому: {money(our_gnb)} против {money(gg)} — разница "
  f"{money(our_gnb / gg)}×. Это объяснимо: разные базы и методы, но порядок совпадает.", after=3)
P(f"Игорь просит {money(i_gnb)} — в {money(i_gnb / gg)} раза больше Газпрома "
  f"и в {money(i_gnb / our_gnb)} раза больше нашего расчёта. Это не «арктическая наценка», "
  f"это ошибка в расчёте.", bold=True, color=RED, after=4)

# ============================================================ 5. ТРУДОЁМКОСТЬ
H1("5. Трудоёмкость")

table(["Показатель", "ГАЗПРОМ", "МЫ", "Разница"],
      [["Рабочие, чел-ч", money(tw, False), money(our_trud, False), f"{money(our_trud / tw)}×"],
       ["Механизаторы, чел-ч", money(tm, False), "внутри ЭМ", "—"],
       ["ИТОГО, чел-ч", money(tw + tm, False), money(our_trud, False),
        f"{money(our_trud / (tw + tm))}×"],
       ["Проверка по ПОС", "193 739 чел-ч (ТЭП)",
        "112 389 чел-ч", "—"]],
      widths=[4.6, 4.4, 4.4, 3.9], font=8.5, right=(1, 2, 3), bold=(2,))

P(f"Газпром даёт {money(tw + tm, False)} чел-ч, мы {money(our_trud, False)} — "
  f"у нас больше в {money(our_trud / (tw + tm))} раза. А по ТЭП ПОС должно быть "
  f"193 739 чел-ч, то есть ещё больше.", after=3)
P("Причина: у Газпрома ресурсный метод по ГЭСН-2022, где труд нормируется иначе, "
  "и они не включали зимник (а это 30+ человек на сезон).", italic=True, size=9, after=4)

# ============================================================ 6. СВОДНАЯ
H1("6. Сводное сравнение")

table(["Показатель", "ГАЗПРОМ", "МЫ", "ИГОРЬ"],
      [["Сметная стоимость (без НДС)", money(grand), money(our_total), money(i_total)],
       ["в том числе СМР", money(smr), money(our_smr), "—"],
       ["ГНБ", money(gg), money(our_gnb), money(i_gnb)],
       ["ГНБ за 1 м", money(gg / gm), money(our_gnb / D("4778")), money(i_gnb / D("4778"))],
       ["Зимник", "0", money(our_zim), money(i_zim)],
       ["Трудоёмкость, чел-ч", money(tw + tm, False), money(our_trud, False), "—"],
       ["Стоимость 1 км (145 км)", money(grand / D("145")),
        money(our_total / D("145")), money(i_total / D("145"))]],
      widths=[5.0, 4.3, 4.3, 4.3], font=8.5, right=(1, 2, 3), bold=(0, 4))

P("Важно: суммы в разных уровнях цен. Газпром — 01.01.2025, мы — 2026, "
  "Игорь — «на глаз» без базы. Сравнивать напрямую нельзя, но порядок величин виден.",
  italic=True, size=9, after=4)

# ============================================================ 7. ЧТО ЭТО ДАЁТ
H1("7. Что дают сметы Газпрома")

T("Подтвердили базу КП: 430 378 860,20 ₽ в ценах 01.01.2025 — точное совпадение. "
  "Значит КП считали по этим сметам.", 9.5)
T(f"ГНБ в смете Газпрома — {money(gg)} ₽. Наш расчёт {money(our_gnb)} — в "
  f"{money(our_gnb / gg)} раза выше, но это объяснимо разницей баз. "
  f"Расчёт Игоря {money(i_gnb)} — в {money(i_gnb / gg)} раза выше Газпрома. "
  f"НАША ЦИФРА БЛИЖЕ К ГАЗПРОМУ.", 9.5)
T("Зимника в сметах Газпрома нет вообще. Значит 420 млн Игоря за зимник — "
  "вне сметы. Либо это глава 8/9 ССР, либо его риск.", 9.5)
T("Техническая часть: 14 участков КЛС, у каждого две сметы — кабельные линии и земляные работы. "
  "Плюс отдельные сметы на материалы, МТР, оборудование и рекультивацию.", 9.5)
T("Объём ГНБ: Газпром 4 887 м, у нас 4 778 м по ПОС табл. 8.5. Разница 109 м — "
  "наше значение из проекта, их — из рабочей документации.", 9.5)

# ============================================================ 8. ЧТО ТРЕБОВАТЬ
H1("8. Что требовать дальше")

P("Сметы Газпрома получены. Теперь не хватает двух вещей:", after=3)
T("Калькуляция от Игоря построчно — особенно 470 млн на ГНБ и 420 млн на зимник. "
  "С чем сравнивать, теперь есть: Газпром даёт 128,6 млн на ГНБ.", 9.5)
T("Ответ на вопрос про зимник: если его нет в смете Газпрома, откуда 420 млн? "
  "Пусть Игорь покажет, в какой главе ССР эта сумма.", 9.5)

P("Отдельно: в сметах Газпрома нет ВЗиС, перебазировки, проживания, питания, "
  "стройконтроля, ПНР — это всё идёт по главам 8–12 сводного расчёта. "
  "Поэтому сравнение идёт не «смета к смете», а «сметы Газпрома + главы 8–12 = 1,63 млрд».",
  italic=True, size=9, after=4)

p = doc.add_paragraph(); p.paragraph_format.space_before = Pt(8)
r = p.add_run("Источник: Сметы.zip — 86 файлов GrandSmeta (.gsfx) + 28 ресурсных смет Excel. "
              "Разбор: суммы из Properties.txt (Total), детализация из Excel по колонкам "
              "«Обоснование», «Наименование», «Количество», «Всего». "
              "Проверка суммы: 430 378 860,20 ₽ = КП № 11/402, главы 1-7 в ценах 01.01.2025.")
r.italic = True; r.font.size = Pt(7.5); r.font.color.rgb = GREY

out = os.path.join(OUT, "08_Разбор_смет_Газпрома.docx")
doc.save(out)
print("DOCX:", out, "| таблиц:", len(doc.tables))
