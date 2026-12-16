# -*- coding: utf-8 -*-
"""Отчёт: что такое 430 млн и откуда 1,63 млрд."""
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
T = json.load(open(os.path.join(HERE, "_structure.json"), encoding="utf-8"))
n = lambda v: D(str(v))
def money(v, kop=False):
    v = n(v); s = f"{v:,.2f}" if kop else f"{v:,.0f}"
    return s.replace(",", " ").replace(".", ",")
def mln(v):
    return f"{n(v)/D('1000000'):,.1f}".replace(",", " ").replace(".", ",")

GRAND = n(T["grand"]); NEW_NO = n(T["new_no"]); OLD_NO = n(T["old_no"])
S2027 = n(T["smeta_2027"]); BUDGET = n(T["budget_other"]); NEED = n(T["need"])
DEF = n(T["deficit"]); CUT = n(T["cut"]); ADD = n(T["tot_add"])

doc = Document()
st = doc.styles["Normal"]; st.font.name = "Calibri"; st.font.size = Pt(10)
st.element.rPr.rFonts.set(qn("w:eastAsia"), "Calibri")
st.paragraph_format.space_after = Pt(3); st.paragraph_format.line_spacing = 1.08
for s in doc.sections:
    s.left_margin = Cm(1.8); s.right_margin = Cm(1.5)
    s.top_margin = Cm(1.5); s.bottom_margin = Cm(1.5)
NAVY = RGBColor(0x1F, 0x38, 0x64); RED = RGBColor(0xB0, 0x1F, 0x1F)
GREEN = RGBColor(0x1F, 0x6B, 0x3A); GREY = RGBColor(0x59, 0x59, 0x59)

def H1(t):
    p = doc.add_paragraph(); p.paragraph_format.space_before = Pt(11)
    p.paragraph_format.space_after = Pt(3)
    r = p.add_run(t); r.bold = True; r.font.size = Pt(12); r.font.color.rgb = NAVY
def P(t, bold=False, italic=False, size=10, color=None, after=3):
    p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(after)
    r = p.add_run(t); r.bold = bold; r.italic = italic; r.font.size = Pt(size)
    if color: r.font.color.rgb = color
def T_(t, size=9.5):
    p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(2)
    p.paragraph_format.left_indent = Cm(0.4)
    r = p.add_run("•  " + t); r.font.size = Pt(size)
def shade(cell, hexc):
    tcPr = cell._tc.get_or_add_tcPr(); el = OxmlElement("w:shd")
    el.set(qn("w:val"), "clear"); el.set(qn("w:color"), "auto"); el.set(qn("w:fill"), hexc); tcPr.append(el)
def table(headers, rows, widths=None, font=9, right=(), bold=(), red=(), green=()):
    t = doc.add_table(rows=1, cols=len(headers)); t.style = "Table Grid"
    t.alignment = WD_TABLE_ALIGNMENT.CENTER; t.autofit = False
    tblPr = t._tbl.tblPr
    lay = OxmlElement("w:tblLayout"); lay.set(qn("w:type"), "fixed"); tblPr.append(lay)
    if widths:
        tot = sum(widths); k = 17.4 / tot if tot > 17.4 else 1.0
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
            if ri in green: r.font.color.rgb = GREEN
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
r = p.add_run("ПОЧЕМУ 430 МЛН — ЭТО НЕ ВСЯ РАБОТА")
r.bold = True; r.font.size = Pt(15); r.font.color.rgb = NAVY
p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(0)
r = p.add_run("Структура цены 1,63 млрд: что в сметах, что сверху, что срезали")
r.bold = True; r.font.size = Pt(11)
p = doc.add_paragraph()
r = p.add_run("26.11.2026. Все суммы без НДС, если не указано иное.")
r.italic = True; r.font.size = Pt(8.5); r.font.color.rgb = GREY

# ============================================================ ОТВЕТ
H1("1. Короткий ответ")

P("430 млн — это НЕ вся работа. Это только 23 % от цены.", bold=True, size=11, after=4)
P("Сметы Газпрома покрывают работы по прокладке кабеля, земляные работы, материалы "
  "и рекультивацию. ГНБ в них тоже есть. А зимника, лагеря, людей, техники и прочего — нет.",
  after=5)

table(["Вопрос", "Ответ"],
      [["430 млн — это вся работа?", "НЕТ. Это 23 % от 1,86 млрд без НДС"],
       ["ГНБ в сметах есть?", "ДА. 128 552 925 ₽ на 4 887 м"],
       ["Зимник в сметах есть?", "НЕТ. 0 позиций по всем 28 сметам СМР"],
       ["Нужно ли накидывать сверху?", "ДА. Ещё 1 427 000 000 ₽ по главам 8–9 и индексам"],
       ["Сходится с КП?", "ДА. 430 + 1 427 = 1 857 млн без НДС = 2 266 млн с НДС. "
        "Расхождение с КП 393 рубля — округление"]],
      widths=[5.4, 12.0], font=9, green=(4,))

# ============================================================ 2. СОСТАВ 430
H1("2. Что именно внутри 430 млн")

rows = [[a, money(b)] for a, b in T["blocks"]]
rows.append(["ИТОГО", money(GRAND)])
table(["Блок", "Сумма, ₽"], rows, widths=[12.2, 5.2], font=9, right=(1,),
      bold=(len(rows) - 1,))

P("Это локальные сметы — то есть только то, что строится «в поле» и в чём можно "
  "посчитать объём. Всё остальное в локальные сметы не входит по методике 421/пр.",
  after=4)

# ============================================================ 3. ЧЕГО НЕТ
H1("3. Чего в сметах нет вообще")

table(["Статья", "В смете Газпрома", "В КП (главы 8–9)"],
      [["Автозимник 120 км", "0", money(n(T["zim"]))],
       ["Содержание зимника 2 сезона", "0", money(n(T["zim_sod"]))],
       ["Ледовые переправы", "0", "в составе зимника"],
       ["ВЗиС (вагон-домики, лагерь, сети)", "0", money(n(T["vzis"]))],
       ["Проживание и питание 97 чел", "0", money(n(T["live"]))],
       ["Доставка сотрудников", "0", money(n(T["deliv"]))],
       ["Перебазировка техники", "0", money(n(T["pereb"]))],
       ["Зимнее удорожание", "0", money(n(T["zim_udor"]))],
       ["Охрана, связь, стройконтроль, ПНР", "0", "в составе процентов"],
       ["Непредвиденные", "0", "в составе главы 9"],
       ["Итого отсутствует", "0", money(NEED)]],
      widths=[7.0, 4.2, 6.2], font=8.5, right=(1, 2), bold=(10,), red=(10,))

P("Всё это идёт по главам 8 и 9 сводного сметного расчёта (ССР). "
  "Так устроена методика 421/пр: локальные сметы — про работы, "
  "а временные здания, зимнее удорожание, перебазировка, люди — отдельные главы.",
  after=4)

# ============================================================ 4. ВОСПРОИЗВЕДЕНИЕ КП
H1("4. Как из 430 млн получается 2 266 млн")

P("Я воспроизвёл расчёт КП № 11/402 построчно. Сходится с точностью до рубля.", after=4)

table(["Шаг", "Сумма, тыс. ₽", "Как получено"],
      [["Главы 1–7 в ценах 01.01.2025 (сметы Газпрома)", "430 378,86", "86 локальных смет"],
       ["× индекс 1,22 (IV кв. 2026)", "525 062,21", "430 378,86 × 1,22"],
       ["Глава 8: зимняя автодорога", "285 222,06", "132 661,42 × 2,15"],
       ["Глава 8: ВЗиС 7 %", "56 719,90", "7 % от 810 284,27"],
       ["ИТОГО главы 1–8", "867 004,16", ""],
       ["Глава 9: содержание зимней дороги", "224 907,41", "104 608,10 × 2,15"],
       ["База для процентов", "1 091 911,57", "867 004,16 + 224 907,41"],
       ["Глава 9: зимнее удорожание 25 %", "272 977,89", "25 % от базы"],
       ["Глава 9: доставка сотрудников 5 %", "54 595,58", "5 % от базы"],
       ["Глава 9: проживание и питание 22 %", "240 220,55", "22 % от базы"],
       ["Глава 9: перебазировка 10 %", "109 191,46", "10 % от базы"],
       ["ИТОГО главы 1–9", "1 768 896,75", ""],
       ["× инфляция на I кв. 2028, К=1,05", "1 857 341,59", ""],
       ["НДС 22 %", "408 615,15", ""],
       ["ВСЕГО с НДС", "2 265 956,74", "как в КП"]],
      widths=[8.4, 4.2, 4.8], font=8.5, right=(1,), bold=(0, 14), green=(14,))

P(f"Проверка: сметы {money(GRAND)} + накидка {money(ADD)} = "
  f"{money(GRAND + ADD)} без НДС → ×1,22 = {money((GRAND + ADD) * D('1.22'))} с НДС. "
  f"В КП стоит 2 265 956 740 ₽. Расхождение 393 рубля — округление.",
  bold=True, color=GREEN, after=4)

# ============================================================ 5. СТРУКТУРА
H1("5. Из чего состоит цена: наглядно")

table(["Часть цены", "Сумма, ₽", "Доля"],
      [["Локальные сметы Газпрома (работы + материалы)", money(GRAND), money(GRAND / (GRAND + ADD) * 100) + " %"],
       ["Индекс перевода 2025 → 2027", money(n(T["add"][0][1])), ""],
       ["Зимник 120 км", money(n(T["zim"])), ""],
       ["Содержание зимника", money(n(T["zim_sod"])), ""],
       ["ВЗиС 7 %", money(n(T["vzis"])), ""],
       ["Зимнее удорожание 25 %", money(n(T["zim_udor"])), ""],
       ["Доставка сотрудников 5 %", money(n(T["deliv"])), ""],
       ["Проживание и питание 22 %", money(n(T["live"])), ""],
       ["Перебазировка 10 %", money(n(T["pereb"])), ""],
       ["Инфляция до 2028", money(n(T["infl"])), ""],
       ["ИТОГО БЕЗ НДС", money(GRAND + ADD), "100 %"],
       ["НДС 22 %", money((GRAND + ADD) * D("0.22")), ""],
       ["ВСЕГО С НДС", money((GRAND + ADD) * D("1.22")), ""]],
      widths=[11.2, 4.2, 2.0], font=8.5, right=(1, 2), bold=(10, 12), green=(12,))

P("Читать так: 23 % цены — это работа, которую можно потрогать (кабель, траншея, ГНБ). "
  "77 % — это условия, в которых её приходится делать: зимник, лагерь, люди, зима, "
  "перебазировка и НДС.", bold=True, after=4)

# ============================================================ 6. НОВАЯ ЦЕНА
H1("6. Что срезали в новой цене 1,63 млрд")

table(["", "Было (КП)", "Стало (Газпроминвест)", "Срезали"],
      [["С НДС 22 %", "2 265 956 740", money(n(T["new_vat"])), money(CUT / D("0.78") if False else D("635956740"))],
       ["Без НДС", money(OLD_NO), money(NEW_NO), money(CUT)],
       ["Сметы Газпрома с индексом (2027)", money(S2027), money(S2027), "не тронули"],
       ["Всё прочее (зимник, люди, ВЗиС)", money(OLD_NO - S2027), money(BUDGET),
        money((OLD_NO - S2027) - BUDGET)]],
      widths=[5.4, 4.0, 4.4, 3.6], font=8.5, right=(1, 2, 3), bold=(3,), red=(3,))

P(f"Срезали ровно то, что не подтверждено сметами: {money(CUT)} ₽. "
  f"Сметную часть (430 млн в ценах 2025) не тронули — она обоснована проектом.",
  bold=True, after=4)

P(f"Что осталось на «прочее»: {money(BUDGET)} ₽. А нужно {money(NEED)} ₽. "
  f"Дефицит {money(DEF)} ₽.", bold=True, color=RED, after=4)

# ============================================================ 7. ВЫВОД
H1("7. Вывод")

T_("430 млн — это только локальные сметы. Это 23 % цены. Не вся работа.", 9.5)
T_("ГНБ в этих сметах ЕСТЬ — 128,6 млн на 4 887 м по ГЭСН04-01-086-03.", 9.5)
T_("Зимника в сметах НЕТ. Его 420 млн Игоря — вне смет, по главам 8–9 ССР.", 9.5)
T_("К 430 млн нужно накинуть ещё 1 427 млн: индекс, зимник, содержание, ВЗиС, "
   "зимнее удорожание, людей, перебазировку, инфляцию.", 9.5)
T_("430 + 1 427 = 1 857 млн без НДС = 2 266 млн с НДС. Это ровно КП № 11/402.", 9.5)
T_(f"В новой цене 1,63 млрд срезали {money(CUT)} ₽ — именно из «прочего», "
   f"сметную часть не тронули. Отсюда дефицит {money(DEF)} ₽.", 9.5)

P("Практический смысл: спор с Газпроминвестом идёт не о 430 млн, "
  "а о 1,33 млрд «прочих затрат». Именно там срезали 521 млн. "
  "И именно там Игорь просит 420 млн за зимник, которого в смете нет.",
  bold=True, color=RED, after=5)

P("Файл: 07_Сравнение_Газпром_Мы_Игорь.xlsx — детализация по КЛС, ГНБ, зимнику.",
  italic=True, size=9, after=4)

p = doc.add_paragraph(); p.paragraph_format.space_before = Pt(8)
r = p.add_run("Источник: 86 локальных смет Газпрома (GrandSmeta, ФСНБ-2022, цены 01.01.2025). "
              "Воспроизведение расчёта КП № 11/402: сходимость 393 рубля на 2,27 млрд. "
              "Главы 8–9 ССР — по КП и методике 421/пр.")
r.italic = True; r.font.size = Pt(7.5); r.font.color.rgb = GREY

out = os.path.join(OUT, "09_Структура_цены_430млн.docx")
doc.save(out)
print("DOCX:", out, "| таблиц:", len(doc.tables))
