# -*- coding: utf-8 -*-
"""Полная сквозная проверка всех трёх файлов с пересчётом."""
import os, sys, json
from decimal import Decimal as D, ROUND_HALF_UP
from openpyxl import load_workbook
from docx import Document

sys.stdout.reconfigure(encoding="utf-8")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС"
n = lambda v: D(str(v).replace(" ", "").replace(",", ".")) if v is not None else D("0")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
ok = fail = 0
def chk(name, cond, detail=""):
    global ok, fail
    if cond:
        ok += 1; print(f"  PASS  {name}")
    else:
        fail += 1; print(f"  FAIL  {name}   -> {detail}")

print("=" * 100)
print("СКВОЗНАЯ ПРОВЕРКА: ЛСР + КАЛЬКУЛЯЦИЯ + ОТЧЁТ")
print("=" * 100)

# ---------------------------------------------------------------- 1. ЛСР
print("\n[1] ЛСР")
p1 = os.path.join(OUT, "01_ЛСР_этап_8.1.1_ФЕР-2020.xlsx")
wb = load_workbook(p1)
chk("6 листов", len(wb.sheetnames) == 6, wb.sheetnames)
chk("Лист «Титул»", "Титул" in wb.sheetnames)
chk("Лист «ЛСР»", "ЛСР" in wb.sheetnames)
chk("Лист «Ведомость объёмов»", "Ведомость объёмов" in wb.sheetnames)
chk("Лист «Ведомость ресурсов»", "Ведомость ресурсов" in wb.sheetnames)
chk("Лист «НР и СП»", "НР и СП" in wb.sheetnames)
chk("Лист «Самопроверка»", "Самопроверка" in wb.sheetnames)

# проверим, что в ЛСР есть графы ОЗП/ЭМ/ЗПМ/МАТ
ws = wb["ЛСР"]
hdr_text = []
for row in ws.iter_rows(min_row=5, max_row=6, values_only=True):
    for v in row:
        if v: hdr_text.append(str(v))
hdr_join = " ".join(hdr_text)
for col in ("ОЗП", "ЭМ", "ЗПМ", "МАТ", "всего"):
    chk(f"Графа «{col}» есть", col in hdr_join, hdr_join[:100])
# коэф. в отдельной ячейке второй строки шапки
hdr2 = [str(ws.cell(row=6, column=c).value) for c in range(1, 14) if ws.cell(row=6, column=c).value]
chk("Графа «коэф.» есть", "коэф." in " ".join(hdr2).lower(), hdr2)

# найдём итоги
tot = {}
for row in ws.iter_rows(values_only=True):
    if row[0] and isinstance(row[0], str):
        s0 = row[0].strip()
        if "ИТОГО СМЕТНАЯ СТОИМОСТЬ БЕЗ НДС" in s0: tot["total"] = row[8]
        if s0.startswith("НДС 22"): tot["nds"] = row[8]
        if "ВСЕГО ПО СМЕТЕ С НДС" in s0: tot["vat"] = row[8]
        if s0.startswith("СМР в базисных ценах"): tot["smr"] = row[8]
chk("Итог без НДС", "total" in tot, tot)
chk("НДС 22 %", "nds" in tot, tot)
chk("Всего с НДС", "vat" in tot, tot)
if all(k in tot for k in ("total", "nds", "vat")):
    t, nd, v = n(tot["total"]), n(tot["nds"]), n(tot["vat"])
    chk("НДС = 22 % от суммы", abs(nd - t * D("0.22")) < 1, f"{nd} vs {Q2(t*D('0.22'))}")
    chk("Итог + НДС = Всего", abs((t + nd) - v) < 1, f"{t+nd} vs {v}")

# самопроверка
wc = wb["Самопроверка"]
npass = sum(1 for row in wc.iter_rows(min_row=4, values_only=True) if row[4] == "PASS")
nfail = sum(1 for row in wc.iter_rows(min_row=4, values_only=True) if row[4] == "FAIL")
chk(f"Самопроверка: {npass} PASS, {nfail} FAIL", nfail == 0 and npass >= 8)

# ведомость объёмов — источники
wv = wb["Ведомость объёмов"]
vols_cnt = 0
with_src = 0
for row in wv.iter_rows(min_row=5, values_only=True):
    if isinstance(row[0], int):
        vols_cnt += 1
        if row[4] and len(str(row[4])) > 15: with_src += 1
chk(f"Ведомость объёмов: {vols_cnt} позиций", vols_cnt >= 15, vols_cnt)
chk(f"У всех есть источник ({with_src}/{vols_cnt})", with_src == vols_cnt)

# НР и СП по видам работ: колонка 1 = код вида работ (001.1, 051.1 и т.д.)
wn = wb["НР и СП"]
nr_cnt = 0
import re as _re
for row in wn.iter_rows(min_row=5, values_only=True):
    if row[0] and _re.fullmatch(r"\d{3}\.\d", str(row[0]).strip()): nr_cnt += 1
chk(f"НР/СП раскрыты по {nr_cnt} видам работ", nr_cnt >= 5, nr_cnt)
# проверим, что НР и СП посчитаны
nr_ok = True
for row in wn.iter_rows(min_row=5, values_only=True):
    if row[0] and _re.fullmatch(r"\d{3}\.\d", str(row[0]).strip()):
        if not row[5] or not row[6] or float(row[5]) <= 0 or float(row[6]) <= 0:
            nr_ok = False
chk("НР и СП по каждому виду > 0", nr_ok)
# проверим базу: НР = ФОТ × %
pct_ok = True
for row in wn.iter_rows(min_row=5, values_only=True):
    if row[0] and _re.fullmatch(r"\d{3}\.\d", str(row[0]).strip()):
        fot, nrp, nr, spp, sp = n(row[4]), n(row[2]), n(row[5]), n(row[3]), n(row[6])
        if abs(nr - Q2(fot * nrp)) > 2 or abs(sp - Q2(fot * spp)) > 2:
            pct_ok = False
chk("НР и СП = % × ФОТ (сверка формул)", pct_ok)

# ---------------------------------------------------------------- 2. КАЛЬКУЛЯЦИЯ
print("\n[2] Калькуляция для директора")
p2 = os.path.join(OUT, "02_Калькуляция_для_директора.xlsx")
wb2 = load_workbook(p2)
chk("4 листа", len(wb2.sheetnames) == 4, wb2.sheetnames)

# сверим итог с ЛСР
wt = wb2["1. Главное"]
calc_total = None
for row in wt.iter_rows(values_only=True):
    if row[1] and "Моя сметная себестоимость" in str(row[1]):
        calc_total = row[2]
chk("Итог калькуляции найден", calc_total is not None, calc_total)
if calc_total and "total" in tot:
    chk("Итог калькуляции = итог ЛСР", abs(n(calc_total) - n(tot["total"])) < 1,
        f"{calc_total} vs {tot['total']}")

# риски
wr = wb2["4. Где срежут объёмы"]
r90 = r50 = D("0")
cnt90 = cnt50 = 0
for row in wr.iter_rows(min_row=2, values_only=True):
    if row[1] == "90 %": r90 += n(row[5]); cnt90 += 1
    if row[1] == "50 %": r50 += n(row[5]); cnt50 += 1
chk(f"Рисков 90 %: {cnt90} шт на {r90:,.0f}", cnt90 >= 3)
chk(f"Рисков 50 %: {cnt50} шт на {r50:,.0f}", cnt50 >= 3)

# техника
wte = wb2["2. Техника"]
tcnt = sum(1 for row in wte.iter_rows(min_row=2, values_only=True) if isinstance(row[0], int))
chk(f"Техника: {tcnt} позиций", tcnt >= 40, tcnt)

# ---------------------------------------------------------------- 3. ОТЧЁТ
print("\n[3] Отчёт")
p3 = os.path.join(OUT, "03_Отчёт_полный_разбор.docx")
d3 = Document(p3)
txt = "\n".join(p.text for p in d3.paragraphs)
for t in d3.tables:
    for row in t.rows:
        txt += "\n" + " | ".join(c.text for c in row.cells)
chk("Отчёт открывается", len(txt) > 5000, len(txt))
chk("НДС 22 % упомянут", "22 %" in txt or "22%" in txt)
chk("НЕТ упоминания НДС 20 %", "НДС 20" not in txt, "найдено 'НДС 20'")
banned = ["важно отметить", "следует отметить", "таким образом", "в заключение",
          "в рамках", "является", "осуществля", "ключевой", "оптимальный",
          "позволит", "обеспечит"]
hits = [(b, txt.lower().count(b)) for b in banned if txt.lower().count(b)]
chk("ИИ-штампов нет", not hits, hits)
ph = [w for w in ("TBD", "TODO", "lorem", "XXX") if w in txt]
chk("Плейсхолдеров нет", not ph, ph)

# сверим цифры в отчёте
if "total" in tot:
    t_str = f"{n(tot['total']):,.2f}".replace(",", " ").replace(".", ",")
    chk(f"Итог ЛСР есть в отчёте ({t_str})", t_str in txt, "не найдено")

# ---------------------------------------------------------------- 4. СВЕРКА МЕЖДУ ФАЙЛАМИ
print("\n[4] Сверка между файлами")
chk("Один и тот же итог во всех файлах",
    calc_total is not None and "total" in tot and abs(n(calc_total) - n(tot["total"])) < 1)

print("\n" + "=" * 100)
print(f"ИТОГО: PASS {ok} / FAIL {fail}")
print("=" * 100)
if fail:
    sys.exit(1)
