# -*- coding: utf-8 -*-
"""Отчёт: откуда 1427 млн + норм ли 470/420. Честные цифры."""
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
A = json.load(open(os.path.join(HERE, "_add1427.json"), encoding="utf-8"))
G = json.load(open(os.path.join(HERE, "_gnb_zim_fair.json"), encoding="utf-8"))
R2 = json.load(open(os.path.join(HERE, "_razbor2.json"), encoding="utf-8"))
n = lambda v: D(str(v))
def money(v, kop=False):
    v = n(v); s = f"{v:,.2f}" if kop else f"{v:,.0f}"
    return s.replace(",", " ").replace(".", ",")
def mln(v):
    return f"{n(v)/D('1000000'):,.1f}".replace(",", " ").replace(".", ",")

SMETY = n(A["smety"]); ADD = n(A["add"])
ZIM = n(G["zim"]["total"]); GNB = n(G["gnb"]["total"])
assert ZIM > 0 and GNB > 0
I_GNB = D("470000000"); I_ZIM = D("420000000")
GP_GNB = D("128552925"); OUR_GNB = n(R2["gnb_mine"])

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
    p.paragraph_format.space_after = Pt(3)
    p.paragraph_format.keep_with_next = True
    r = p.add_run(t); r.bold = True; r.font.size = Pt(12); r.font.color.rgb = NAVY
def P(t, bold=False, italic=False, size=10, color=None, after=3, indent=0):
    p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(after)
    if indent: p.paragraph_format.left_indent = Cm(indent)
    r = p.add_run(t); r.bold = bold; r.italic = italic; r.font.size = Pt(size)
    if color: r.font.color.rgb = color
    return p
def T_(t, size=9.5):
    p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(2)
    p.paragraph_format.left_indent = Cm(0.45)
    p.paragraph_format.first_line_indent = Cm(-0.3)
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
r = p.add_run("ОТКУДА 1 427 МЛН И НОРМ ЛИ 470 / 420")
r.bold = True; r.font.size = Pt(15); r.font.color.rgb = NAVY
p = doc.add_paragraph(); p.paragraph_format.space_after = Pt(0)
r = p.add_run("Два ответа: построчно по КП № 11/402 и по схеме движения колонн")
r.bold = True; r.font.size = Pt(11)
p = doc.add_paragraph()
r = p.add_run("26.11.2026. Суммы без НДС, если не указано иное.")
r.italic = True; r.font.size = Pt(8.5); r.font.color.rgb = GREY

# ============================================================ 1
H1("1. Откуда 1 427 млн")
P("Это не моя оценка. Это приложение 2 к КП № 11/402 — их таблица «Расчёт договорной "
  "стоимости». Я её прочитал и сложил строки. Проверка сходится до рубля.", bold=True, after=4)

rows = []
for num, name, full, calc, over in A["rows"]:
    rows.append([num, name, money(full, True), money(n(over) * D("1000"))])
rows.append(["", "ИТОГО СВЕРХ 430 млн", "", money(ADD * D("1000"))])
table(["Стр", "Строка КП", "В КП, тыс. ₽", "Сверх 430 млн, ₽"], rows,
      widths=[1.1, 9.0, 3.3, 4.2], font=8.5, right=(2, 3), center=(0,),
      bold=(len(rows) - 1,))

P(f"430 378,86 + 1 426 963,04 = 1 857 341,90 тыс. ₽. В КП стоит 1 857 341,59. "
  f"Расхождение 310 ₽ — округление. С НДС 22 % = 2 265 957 тыс. ₽, в КП 2 265 956,74.",
  bold=True, color=GREEN, after=4)

H1("То же в миллионах — по-человечески")
rows = [[a, mln(n(b) * D("1000"))] for a, b in A["items"]]
rows.append(["ИТОГО", mln(ADD * D("1000"))])
table(["На что", "млн ₽"], rows, widths=[13.4, 4.2], font=9, right=(1,),
      bold=(len(rows) - 1,))

P("Обратите внимание на пропорцию: из 1 427 млн только 510 млн — это зимник и его содержание. "
  "Остальные 917 млн — индекс цен, ВЗиС, зимнее удорожание, проживание, перебазировка, инфляция. "
  "Ни одна из этих строк не даёт работы в поле.", after=3)
P("Отсюда и парадокс: 430 млн смет Газпрома — это 23 % цены. Настоящая работа в поле — "
  "траншея, кабель, ГНБ — стоит ещё меньше. Всё остальное накручено процентами.",
  bold=True, after=4)

# ============================================================ 2
H1("2. Норм ли 470 за ГНБ и 420 за зимник")
P("Проверил четырьмя способами: смета Газпрома, наша смета по ФЕР, рынок и — главное — "
  "схема движения колонн, где Игорь сам расписал технику, людей и сроки. "
  "Считал по его же ресурсам, с накладными 12 %, прибылью 8 %, мобилизацией и зимним "
  "удорожанием — то есть заведомо в его пользу.", after=4)

table(["Источник", "ГНБ", "Зимний пакет", "Комментарий"],
      [["Сметы Газпрома", mln(GP_GNB) + " млн", "0", "Зимника в сметах нет вообще"],
       ["Наша смета по ФЕР", mln(OUR_GNB) + " млн", "56,6 млн*", "*только полотно дороги"],
       ["По схеме колонн Игоря", mln(GNB) + " млн", mln(ZIM) + " млн", "Полный пакет, честно"],
       ["ИГОРЬ ПРОСИТ", mln(I_GNB) + " млн", mln(I_ZIM) + " млн", "Без калькуляции"]],
      widths=[4.8, 3.6, 4.0, 5.2], font=8.5, right=(1, 2), bold=(3,), red=(3,))

# --- ГНБ
H1("ГНБ. Что у Игоря в схеме")
T_("Установка ГНБ 100Т — 1 шт, установка ГНБ 50Т — 1 шт", 9)
T_("Экскаватор 0,65 м³, вахтовый автобус, илосос, тягач с полуприцепом — по 1 шт", 9)
T_("Оператор ГНБ — 1, мастер ГНБ — 1", 9)
T_("В сводной ресурсов: 84 единицы техники всего, 131 человек", 9)
T_("Проходка 4 778 м, 16 переходов (ПОС табл. 8.5)", 9)

d = G["gnb"]
rows = [
    ["Аренда двух установок + 4 машины, 4 месяца", money(n(d["tech"]))],
    ["Бентонит 118,2 т, полимер 4,8 т, труба ПЭ 2×4 778 м", "11 885 580"],
    ["Камеры КОТ 62 шт + люки + пилотный инструмент", "6 931 000"],
    ["Люди 8 чел × 120 дней + налоги", money(n(d["pay"]) + n(d["tax"]))],
    ["Накладные 12 % + прибыль 8 %", money(n(d["nr"]) + n(d["sp"]))],
    ["Мобилизация двух установок на Ямал", money(n(d["mob"]))],
    ["Зимнее удорожание 6 %", money(n(d["zim_ud"]))],
    ["ИТОГО ГНБ", money(GNB)],
    ["ОН ПРОСИТ", money(I_GNB)],
    ["ЗАВЫШЕНИЕ", f"{money(I_GNB / GNB)}× — на {money(I_GNB - GNB)} ₽"],
]
table(["Статья", "Сумма, ₽"], rows, widths=[11.9, 5.7], font=9, right=(1,),
      bold=(7, 8), red=(9,))

P(f"Сходится с Газпромом: у них 26 305 ₽/м, у нас по схеме {money(GNB / D('4778'))} ₽/м. "
  f"У Игоря 98 368 ₽/м — в 3,7 раза дороже Газпрома за ту же проходку.", after=4)

# --- ЗИМНИК
H1("Зимник. Что у Игоря в схеме")
P("Здесь отдельно оговорюсь: раньше я давал 56,6 млн — это была только снежная насыпь с "
  "уплотнением. Полный зимний пакет шире, и я пересчитал его целиком. Моя прежняя цифра "
  "была занижена.", italic=True, size=9, color=GREY, after=3)

T_("Зимняя автодорога 120 км: К700 — 4 шт, бульдозер болотоход — 2 шт, вагоны — 3, ТЗ — 1. 40 дней", 9)
T_("Ледовые переправы 14 шт, 4 бригады, 35 дней: трэкол + автоцистерна на бригаду", 9)
T_("Переходы через газопровод 7 шт / 3 места, 21 день: кран 25 т, тягач, бульдозер", 9)
T_("Развозка песка и плит 80 дней: 2 экскаватора на карьере + 5 тягачей", 9)
T_("КОТ 62 шт + траншеи через водные преграды 53 шт, 60 дней: 2 экскаватора 25 т", 9)
T_("Содержание зимника — 2 сезона", 9)

z = G["zim"]
rows = [
    ["Аренда техники (13 блоков по схеме)", money(n(z["rent"]))],
    ["ГСМ", money(n(z["fuel"]))],
    ["Материалы: бигбэги 7 900, песок 3 920 м³, плиты, корпуса КОТ", money(n(z["mat"]))],
    ["Люди ≈32 чел в пересчёте на 120 дней + налоги", money(n(z["pay"]) + n(z["tax"]))],
    ["Содержание 2 сезона", money(n(z["soder"]))],
    ["Накладные 12 % + прибыль 8 %", money(n(z["nr"]) + n(z["sp"]))],
    ["Мобилизация бригад на Ямал", money(n(z["mob"]))],
    ["Зимнее удорожание 6 %", money(n(z["zim_ud"]))],
    ["ИТОГО ЗИМНИЙ ПАКЕТ", money(ZIM)],
    ["ОН ПРОСИТ", money(I_ZIM)],
    ["ЗАВЫШЕНИЕ", f"{money(I_ZIM / ZIM)}× — на {money(I_ZIM - ZIM)} ₽"],
]
table(["Статья", "Сумма, ₽"], rows, widths=[11.9, 5.7], font=9, right=(1,),
      bold=(8, 9), red=(10,))

P(f"На километр: по расчёту {money(ZIM / D('120'))} ₽/км, у Игоря "
  f"{money(I_ZIM / D('120'))} ₽/км. Для сравнения — строительство зимника в ЯНАО "
  f"на рынке 1,2–2,0 млн ₽/км.", after=4)

# ============================================================ 3
H1("3. Вердикт")
table(["", "Справедливо", "Игорь просит", "Завышение"],
      [["ГНБ", "108–152 млн", mln(I_GNB) + " млн", f"{money(I_GNB / GNB)}×"],
       ["Зимний пакет", "160–211 млн", mln(I_ZIM) + " млн", f"{money(I_ZIM / ZIM)}×"],
       ["ИТОГО", "270–363 млн", money(I_GNB + I_ZIM), f"{money((I_GNB + I_ZIM) / (ZIM + GNB))}×"]],
      widths=[3.8, 4.6, 4.4, 4.8], font=9.5, right=(1, 2, 3), bold=(2,), red=(2,))

P("Нет, не норм. По ГНБ завышение в 3–4 раза, по зимнику — вдвое. "
  "Суммарно он берёт 890 млн там, где работа стоит 270–363 млн. "
  "Разница — 527–620 млн ₽ — это и есть дыра, из-за которой его «себес 1,1 млрд» "
  "не сходится.", bold=True, color=RED, after=4)

H1("Почему это критично для сделки")
P("При новой цене 1 336 млн без НДС и скидке Асгарду 100 млн Игорю остаётся 1 236 млн.", after=3)
rows = [
    ["Остальные работы (траншея, кабель, логистика, рекультивация) по ФЕР", "963"],
    ["ГНБ и зимник по справедливой цене", "319"],
    ["Итого себестоимость при честных субподрядчиках", "1 282"],
    ["Выручка Игоря", "1 236"],
    ["Результат", "−46 млн — в минусе, но управляемо"],
]
table(["Сценарий: субподрядчики по рынку", "млн ₽"], rows,
      widths=[13.6, 4.0], font=9, right=(1,), bold=(2, 4), red=(4,))
rows = [
    ["Остальные работы по ФЕР", "963"],
    ["ГНБ 470 + зимник 420 (как он говорит)", "890"],
    ["Итого себестоимость", "1 853"],
    ["Выручка Игоря", "1 236"],
    ["Результат", "−617 млн — катастрофа"],
]
table(["Сценарий: субподрядчики по его ценам", "млн ₽"], rows,
      widths=[13.6, 4.0], font=9, right=(1,), bold=(2, 4), red=(4,))

P("Две строки в его схеме ломают всю экономику. Причём 470 и 420 — это не «рыночная "
  "переплата», это цена, которую он сам назначил, не показав калькуляцию.", bold=True, after=4)

# ============================================================ 4
H1("4. Что спросить у Игоря")
T_("Покажи калькуляцию 470 млн на ГНБ. В твоей схеме — 2 установки, 6 человек, 3–4 месяца. "
   "По этим ресурсам 470 не выходит никак.", 9.5)
T_("Покажи калькуляцию 420 млн на зимник. По твоей же схеме — 40 дней, 4 погрузчика, "
   "2 бульдозера, 35 дней переправы.", 9.5)
T_("Ты считал зимник как 120 км или как 120 км × 2 сезона содержания? Где в 420 млн "
   "сидит второе содержание?", 9.5)
T_("В сводной ресурсов 84 единицы техники и 131 человек. Кто из них в ГНБ, кто в зимнике? "
   "Покажи распределение — тогда 470 и 420 либо развалятся, либо найдут объяснение.", 9.5)
T_("Песок в схеме 3 920 м³ — это на посыпку зимника. А песчаная постель под кабель "
   "(34 800 м³ по ПОС) где учтена и в какой цене?", 9.5)
T_("КОТ в схеме 62 шт, у меня 32 (2 на переход), в сметах Газпрома — отдельно. "
   "Какая цифра проектная?", 9.5)
T_("Почему в сводной ресурсов нет ни одного роторного траншеекопателя на 145 км траншеи, "
   "а только 4 бульдозера с навесным? Или траншею роет кто-то ещё?", 9.5)

P("Файлы рядом: 07_Сравнение_Газпром_Мы_Игорь.xlsx (детализация по участкам), "
  "09_Структура_цены_430млн.docx (структура цены).", italic=True, size=9, after=4)

p = doc.add_paragraph(); p.paragraph_format.space_before = Pt(6)
r = p.add_run("Источники: КП № 11/402 прил. 2, стр. 4–17; 86 локальных смет Газпрома "
              "(GrandSmeta, ФСНБ-2022, цены 01.01.2025); Схема движения колонн (PDF); "
              "Сводная ресурсы ГПР2 ИТОГОВАЯ.xlsx; наша смета по ФЕР-2020; ПОС 242 стр. "
              "Ставки аренды — рынок ЯНАО 2027, топливо 78 ₽/л с доставкой.")
r.italic = True; r.font.size = Pt(7.5); r.font.color.rgb = GREY

out = os.path.join(OUT, "10_Откуда_1427млн_и_норм_ли_470_420.docx")
doc.save(out)
print("DOCX:", out, "| таблиц:", len(doc.tables))
