# -*- coding: utf-8 -*-
"""Ищу строку кабеля в ресурсных сметах ГП (xlsx из архива Сметы.zip)."""
import os, sys, warnings
sys.stdout.reconfigure(encoding="utf-8")
warnings.filterwarnings("ignore")
from openpyxl import load_workbook

DIRS = [r"C:\Users\Nikita-ASGARD\Downloads\Сметы", r"C:\Users\Nikita-ASGARD\Downloads\_smetы",
        r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_smetы"]
found = None
for d in DIRS:
    if os.path.isdir(d):
        found = d
        break
if not found:
    for root in (r"C:\Users\Nikita-ASGARD\Downloads", r"C:\Users\Nikita-ASGARD\Desktop"):
        for dp, dn, fn in os.walk(root):
            xs = [f for f in fn if f.lower().endswith(".xlsx") and "смет" in f.lower()]
            if xs:
                found = dp
                break
        if found:
            break
print("каталог со сметами:", found)
if not found:
    sys.exit("не найден")

files = sorted(os.listdir(found))
print("файлов:", len(files))
KLS1 = [f for f in files if "5-1-1Р" in f or "5-1-1" in f]
print("КЛС1:", KLS1[:2])
if not KLS1:
    KLS1 = files[:1]

wb = load_workbook(os.path.join(found, KLS1[0]), data_only=True)
print("листы:", wb.sheetnames[:6])
ws = wb[wb.sheetnames[0]]
print(f"\n{ws.max_row} x {ws.max_column}")
for r in range(1, min(ws.max_row + 1, 90)):
    cells = []
    for c in range(1, min(ws.max_column + 1, 12)):
        v = ws.cell(row=r, column=c).value
        if v is not None:
            s = str(v).replace("\n", " ")
            if len(s) > 40:
                s = s[:40] + "…"
            cells.append(s)
    if cells:
        print(f"R{r:<3} " + " | ".join(cells))
