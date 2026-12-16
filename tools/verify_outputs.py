# -*- coding: utf-8 -*-
"""Независимая проверка всех выходных файлов."""
import os, sys, json
from decimal import Decimal as D
from openpyxl import load_workbook
from docx import Document

sys.stdout.reconfigure(encoding="utf-8")
OUT = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС"
n = lambda v: D(str(v))
ok = fail = 0
def chk(name, cond, detail=""):
    global ok, fail
    if cond:
        ok += 1; print(f"  PASS  {name}")
    else:
        fail += 1; print(f"  FAIL  {name}  {detail}")

print("=" * 90)
print("НЕЗАВИСИМАЯ ПРОВЕРКА ФАЙЛОВ")
print("=" * 90)

files = sorted(os.listdir(OUT))
print(f"\nФайлов в папке: {len(files)}")
for f in files:
    p = os.path.join(OUT, f)
    print(f"  {f:<50} {os.path.getsize(p):>9,} байт")

print("\n--- 1. ЛСР ---")
p1 = os.path.join(OUT, "01_ЛСР_этап_8.1.1_ФЕР-2020.xlsx")
wb = load_workbook(p1)
chk("Файл открывается", True)
chk("3 листа", len(wb.sheetnames) == 3, wb.sheetnames)
w3 = wb["Проверка арифметики"]
allpass = True
cnt = 0
for row in w3.iter_rows(min_row=4, max_row=w3.max_row, values_only=True):
    if row[4] in ("PASS", "FAIL"):
        cnt += 1
        if row[4] != "PASS": allpass = False
chk(f"Все проверки арифметики PASS ({cnt} шт)", allpass and cnt >= 8)

ws = wb["ЛСР"]
vals = {}
for row in ws.iter_rows(values_only=True):
    if row[0] and isinstance(row[0], str) and "ИТОГО СМЕТНАЯ" in row[0]:
        vals["total"] = row[8]
    if row[0] and isinstance(row[0], str) and "ВСЕГО ПО СМЕТЕ" in row[0]:
        vals["vat"] = row[8]
    if row[0] and isinstance(row[0], str) and row[0].startswith("НДС 20"):
        vals["nds"] = row[8]
chk("Итог без НДС найден", "total" in vals, vals)
chk("НДС найден", "nds" in vals)
chk("Итог с НДС найден", "vat" in vals)
if "total" in vals and "nds" in vals and "vat" in vals:
    t, nd, v = n(vals["total"]), n(vals["nds"]), n(vals["vat"])
    chk("НДС = 20 % от итога", abs(nd - t * D("0.20")) < 1, f"{nd} vs {t*D('0.20')}")
    chk("Итог + НДС = Всего", abs((t + nd) - v) < 1, f"{t+nd} vs {v}")

w2 = wb["Ведомость ресурсов"]
lab_total = None
for row in w2.iter_rows(values_only=True):
    if row[1] == "ИТОГО ТРУДОЁМКОСТЬ":
        lab_total = row[3]
chk("Трудоёмкость в ведомости есть", lab_total is not None, lab_total)

print("\n--- 2. Калькуляция ---")
p2 = os.path.join(OUT, "02_Калькуляция_для_директора.xlsx")
wb2 = load_workbook(p2)
chk("Файл открывается", True)
chk("4 листа", len(wb2.sheetnames) == 4, wb2.sheetnames)
ws_t = wb2["2. Техника"]
tech_cnt = 0
for row in ws_t.iter_rows(min_row=2, values_only=True):
    if isinstance(row[0], int): tech_cnt += 1
chk(f"Техника: {tech_cnt} позиций", tech_cnt >= 40, tech_cnt)
ws_r = wb2["4. Где срежут объёмы"]
risk_cnt = 0
risk_sum = D("0")
for row in ws_r.iter_rows(min_row=2, values_only=True):
    if row[1] in ("90 %", "50 %"):
        risk_cnt += 1
        risk_sum += n(row[5])
chk(f"Рисков: {risk_cnt}", risk_cnt >= 8, risk_cnt)
chk("Сумма рисков > 100 млн", risk_sum > D("100000000"), risk_sum)

print("\n--- 3. Отчёт ---")
p3 = os.path.join(OUT, "03_Отчёт_полный_разбор.docx")
d3 = Document(p3)
txt = "\n".join(p.text for p in d3.paragraphs)
for t in d3.tables:
    for r in t.rows:
        txt += "\n" + " | ".join(c.text for c in r.cells)
chk("Отчёт открывается", True)
chk(f"Таблиц: {len(d3.tables)}", len(d3.tables) >= 10, len(d3.tables))
banned = ["важно отметить", "следует отметить", "таким образом", "в заключение",
          "в рамках", "является", "осуществля", "ключевой", "оптимальный",
          "позволит", "обеспечит", "в свою очередь", "тем не менее"]
hits = [(b, txt.lower().count(b)) for b in banned if txt.lower().count(b)]
chk("ИИ-штампов нет", not hits, hits)
ph = [(w, txt.count(w)) for w in ("TBD", "TODO", "lorem", "XXX", "уточняется") if txt.count(w)]
chk("Плейсхолдеров нет", not ph, ph)
chk("Упомянут 421/пр", "421/пр" in txt)
chk("Упомянут ФЕР-2020", "ФЕР-2020" in txt)
chk("Есть раздел про песок", "песок" in txt.lower())
chk("Есть раздел про зимник", "зимник" in txt.lower())
chk("Упомянут 812/пр", "812/пр" in txt)
chk("Упомянут 774/пр", "774/пр" in txt)

print("\n" + "=" * 90)
print(f"ИТОГО: PASS {ok} / FAIL {fail}")
print("=" * 90)
