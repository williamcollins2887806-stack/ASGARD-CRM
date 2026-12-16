# -*- coding: utf-8 -*-
"""Отчёт: 470 и 420 под ключ с маржой 30 % — сколько должно быть на самом деле."""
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
PD = json.load(open(os.path.join(HERE, "_podkluch.json"), encoding="utf-8"))
MR = json.load(open(os.path.join(HERE, "_marza.json"), encoding="utf-8"))
n = lambda v: D(str(v))
def money(v):
    return f"{n(v):,.0f}".replace(",", " ")
def ml(v):
    return f"{n(v)/D('1000000'):,.1f}".replace(",", " ").replace(".", ",")

GC = n(MR["gnb"]["cost"]); ZC = n(MR["zim"]["cost"])
GP = n(PD["gnb"]["price"]); ZP = n(PD["zim"]["price"])
IG = D("470000000"); IZ = D("420000000")
TOT_COST = n(MR["total"]["cost"]); TOT_PRICE = n(PD["total"]["price"])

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
r = p.add_run("470 И 420 «ПОД КЛЮЧ С МАРЖОЙ 30 %»: ПРОВЕРКА")
r.bold = True; r.font.size = Pt(14); r.font.color.rgb = NAVY
p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(0)
r = p.add_run("Три исполнителя: Игорь (траншея, кабель, городок), ГНБ, зимник. "
              "Субчики возят, кормят и обеспечивают себя сами.")
r.bold = True; r.font.size = Pt(10)
p = doc.add_paragraph()
r = p.add_run("26.11.2026. Суммы без НДС.")
r.italic = True; r.font.size = Pt(8.5); r.font.color.rgb = GREY

# ============================================================ 1
H1("1. Ответ коротко")
P("Твоя гипотеза верна. Даже если субчик полностью обеспечивает себя — техника, "
  "топливо, люди, налоги, питание, жильё, вахта, мобилизация — и сверху кладёт 30 % маржи, "
  "ни 470, ни 420 не получается.", bold=True, after=4)

table(["", "Себестоимость", "+ маржа 30 %", "Игорь платит", "Завышение"],
      [["ГНБ", ml(GC), ml(GP), ml(IG), f"×{(IG / GP):.1f}"],
       ["Зимник", ml(ZC), ml(ZP), ml(IZ), f"×{(IZ / ZP):.1f}"],
       ["ИТОГО", ml(TOT_COST), ml(TOT_PRICE), "890,0", f"×{(D('890000000') / TOT_PRICE):.1f}"]],
      widths=[3.6, 4.2, 4.0, 4.0, 3.0], font=9, right=(1, 2, 3, 4),
      bold=(2,), red=(0, 1, 2))

P(f"Переплата {ml(D('890000000') - TOT_PRICE)} млн. Это не «рыночная цена под ключ» — "
  f"это {(IG - GC) / IG * 100:.0f} % маржи по ГНБ и {(IZ - ZC) / IZ * 100:.0f} % по зимнику.",
  bold=True, color=RED, after=4)

# ============================================================ 2
H1("2. Что я заложил в себестоимость — по максимуму")
P("Считал в пользу субчика, а не в свою. Всё, что он мог бы захотеть, включено:", after=3)
T_("Аренда всей техники по рынку ЯНАО 2027 с экипажем (не своя, а дорогая)", 9)
T_("Топливо 78 ₽/л — с доставкой на трассу, не оптовая цена", 9)
T_("Зарплата 3 800 ₽/смену рабочим, 4 200 ₽/смену ГНБ-специалистам", 9)
T_("Налоги на ФОТ 49,66 % — полный тариф для Крайнего Севера", 9)
T_("Питание 1 800 ₽/чел-день, бытовые 600 ₽/чел-день", 9)
T_("Авиабилеты Тюмень — Бованенково 42 000 ₽, по 2 заезда туда-обратно", 9)
T_("Мобилизация техники на тралах: 28 млн зимник, 32 млн ГНБ", 9)
T_("Накладные субчика 15 % — контора, ИТР, связь, охрана, лицензии", 9)
T_("Содержание зимника 2 сезона — 33 млн", 9)

H1("Зимник — как считалось")
table(["Статья", "Сумма"],
      [["Аренда техники (13 блоков: К700, бульдозеры, тягачи, экскаваторы)", money(PD["zim"]["rent"])],
       ["ГСМ", money(PD["zim"]["fuel"])],
       ["Материалы: бигбэги 7 900, песок 3 920 м³, плиты, короба КОТ", money(PD["zim"]["mat"])],
       ["ФОТ: 3 865 чел-дней", money(PD["zim"]["pay"])],
       ["Налоги на ФОТ", money(PD["zim"]["tax"])],
       ["Питание + бытовые + вахта", money(n(PD["zim"]["food"]) + n(PD["zim"]["live"]) + n(PD["zim"]["tickets"]))],
       ["Содержание 2 сезона", money(PD["zim"]["soder"])],
       ["Мобилизация", money(PD["zim"]["mob"])],
       ["ПРЯМЫЕ", money(PD["zim"]["direct"])],
       ["Накладные 15 %", money(PD["zim"]["nr"])],
       ["СЕБЕСТОИМОСТЬ", money(ZC)],
       ["Маржа 30 %", money(PD["zim"]["mar"])],
       ["ЦЕНА ПОД КЛЮЧ", money(ZP)],
       ["Игорь платит", money(IZ)],
       ["Завышение", money(IZ - ZP)]],
      widths=[12.6, 5.0], font=8.5, right=(1,), bold=(8, 10, 12, 13), red=(14,))

H1("ГНБ — как считалось")
table(["Статья", "Сумма"],
      [["Аренда установок 100Т и 50Т + 4 машины, 4 месяца", money(PD["gnb"]["tech"])],
       ["Материалы: бентонит, полимер, труба 2×4 778 м, 62 КОТ", money(PD["gnb"]["mat"])],
       ["ФОТ: 8 чел × 120 дней + налоги", money(n(PD["gnb"]["pay"]) + n(PD["gnb"]["tax"]))],
       ["Питание, быт, вахта", money(n(PD["gnb"]["food"]) + n(PD["gnb"]["live"]) + n(PD["gnb"]["tickets"]))],
       ["ПРЯМЫЕ (с мобилизацией 32 млн)", money(PD["gnb"]["direct"])],
       ["Накладные 15 %", money(PD["gnb"]["nr"])],
       ["СЕБЕСТОИМОСТЬ", money(GC)],
       ["Маржа 30 %", money(PD["gnb"]["mar"])],
       ["ЦЕНА ПОД КЛЮЧ", money(GP)],
       ["Игорь платит", money(IG)],
       ["Завышение", money(IG - GP)]],
      widths=[12.6, 5.0], font=8.5, right=(1,), bold=(4, 6, 8, 9), red=(10,))

# ============================================================ 3
H1("3. Обратный счёт: какая маржа там реально")
P("Если принять мою себестоимость за базу, вот что заложено в его цифрах:", after=3)
table(["", "Себестоимость", "Игорь платит", "Наценка к себесу", "Маржа к цене"],
      [["ГНБ", ml(GC), ml(IG), f"{(IG-GC)/GC*100:.0f} %", f"{(IG-GC)/IG*100:.0f} %"],
       ["Зимник", ml(ZC), ml(IZ), f"{(IZ-ZC)/ZC*100:.0f} %", f"{(IZ-ZC)/IZ*100:.0f} %"],
       ["ИТОГО", ml(TOT_COST), "890,0", f"{(D('890000000')-TOT_COST)/TOT_COST*100:.0f} %",
        f"{(D('890000000')-TOT_COST)/D('890000000')*100:.0f} %"]],
      widths=[3.4, 4.2, 4.0, 3.6, 3.4], font=9, right=(1, 2, 3, 4), bold=(2,), red=(0, 1, 2))

P("Нормальная маржа субподрядчика в ЯНАО — 15–30 % к цене. В 470 млн заложено 76 %. "
  "Это не субподряд. Это перепродажа с трёхкратной наценкой.", bold=True, color=RED, after=4)

# ============================================================ 4
H1("4. А если я чего-то не учёл")
P("Проверил обратным счётом: при каких допущениях 470 и 420 становятся оправданными.", after=3)

P("ГНБ. Чтобы выйти на 470 с маржой 30 %, себестоимость должна быть "
  f"{ml(MR['gnb']['need_cost'])} млн. У меня {ml(GC)}. Разрыв {ml(n(MR['gnb']['need_cost'])-GC)} млн. "
  "Во что он может превратиться:", after=2)
T_(f"Проходка не 4 778 м, а {money(n(MR['gnb']['need_cost'])/GC*D('4778'))} м — "
   f"в {(n(MR['gnb']['need_cost'])/GC):.1f} раза больше, чем в ПОС табл. 8.5", 9)
T_(f"Установок не 2, а {money(n(MR['gnb']['need_cost'])/GC*D('2'))} одновременно", 9)
T_("Срок не 4 месяца, а 6–7 — но тогда простой съест маржу", 9)

P("Зимник. Чтобы выйти на 420, себестоимость должна быть "
  f"{ml(MR['zim']['need_cost'])} млн. У меня {ml(ZC)}. Разрыв "
  f"{ml(n(MR['zim']['need_cost'])-ZC)} млн:", after=2)
T_(f"Дорога не 120 км, а {money(n(MR['zim']['need_cost'])/ZC*D('120'))} км", 9)
T_(f"Песок не 3 920 м³, а {money(n(MR['zim']['need_cost'])/ZC*D('3920'))} м³", 9)
T_("Три сезона содержания вместо двух", 9)

P("В схеме движения колонн чёрным по белому: 120 км, 40 дней, 3 920 м³ песка, "
  "4 778 м проходки, 16 переходов. Если он считал другие объёмы — пусть покажет лист. "
  "Пока листа нет, его цифры ничем не подтверждены.", bold=True, after=4)

# ============================================================ 5
H1("5. Что это меняет для сделки")
table(["", "Субы 890", "Под ключ + 30 %"],
      [["Субподряд", "890,0", ml(TOT_PRICE)],
       ["Остаток на наши работы", "446,1", ml(n(MR["deal"]["avail_fair"]))],
       ["Нам нужно (городок, кабель, ПНР, общие, траншея)", ml(n(MR["deal"]["ours"])),
        ml(n(MR["deal"]["ours"]))],
       ["РЕЗУЛЬТАТ", "+81,2", f"+{ml(n(MR['deal']['resfair']))}"]],
      widths=[8.6, 4.4, 4.6], font=9, right=(1, 2), bold=(3,), green=(3,))

P(f"Разница {ml(n(MR['deal']['resfair']) - n(MR['deal']['res890']))} млн — столько мы теряем "
  f"на одной только переплате субподряду. И это до того, как Асгард заберёт свои 100 млн.",
  bold=True, color=GREEN, after=4)

P(f"Если Асгард забирает 100 млн при справедливом субподряде — остаётся "
  f"{ml(n(MR['deal']['resfair_100']))} млн. Всё равно плюс. "
  f"Сейчас же при 890 млн и скидке 100 млн мы уходим в минус 18,8 млн.",
  bold=True, after=4)

# ============================================================ 6
H1("6. Вопросы Игорю — по одному на цифру")
T_("ГНБ 470 млн. ПОС даёт 4 778 м проходки и 16 переходов. Покажи калькуляцию: "
   "сколько метров, сколько установок, сколько месяцев.", 9.5)
T_("Зимник 420 млн. В твоей схеме 120 км, 40 дней, 3 920 м³ песка. Покажи, "
   "откуда 420 при этих объёмах.", 9.5)
T_("Ты считал субчиков как «под ключ с маржой» или это просто цифра, которую они назвали? "
   "Если цифра — принеси их расчёт, а не свою интерпретацию.", 9.5)
T_("Кто эти два субчика? Можно с ними поговорить напрямую? Если нельзя — почему.", 9.5)
T_("Почему ГНБ дороже зимника в 1,12 раза, хотя зимник — 120 км дороги с переправами "
   "и содержанием на 2 сезона, а ГНБ — 4,8 км проходки? Это несоразмерно.", 9.5)

P("Пока на эти пять вопросов нет ответов с листами, 890 млн — не согласованная цена, "
  "а заявка. Согласовывать её нельзя.", bold=True, color=RED, after=4)

p = doc.add_paragraph(); p.paragraph_format.space_before = Pt(6)
r = p.add_run("Источники: Схема движения колонн (PDF) — объёмы, сроки, ресурсы; "
              "Сводная ресурсы ГПР2 ИТОГОВАЯ.xlsx — 84 ед. техники, 131 чел; "
              "ПОС 242 стр. табл. 8.5 — 4 778 м, 16 переходов; наша смета по ФЕР-2020. "
              "Ставки — рынок ЯНАО 2027, топливо 78 ₽/л с доставкой.")
r.italic = True; r.font.size = Pt(7.5); r.font.color.rgb = GREY

out = os.path.join(OUT, "12_470_и_420_под_ключ_с_маржой_проверка.docx")
doc.save(out)
print("DOCX:", out, "| таблиц:", len(doc.tables))
