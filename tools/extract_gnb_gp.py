import os, sys, re, warnings, json
sys.stdout.reconfigure(encoding="utf-8")
warnings.filterwarnings("ignore")
from openpyxl import load_workbook
from decimal import Decimal as D

EX = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенко ВОЛС".replace("Бованенко", "Бованенково") + r"\_сметы_гп\Сметы\смр\ексель"

GNB_PAT = re.compile(r"(25-10-001|25-10-002|04-01-079|04-01-080|бестраншейн|горизонтальн|бурен|ГНБ)", re.IGNORECASE)

rows = []
for f in sorted(os.listdir(EX)):
    if not f.endswith(".xlsx"): continue
    wb = load_workbook(os.path.join(EX, f), data_only=True)
    ws = wb[wb.sheetnames[0]]
    for r in range(1, ws.max_row + 1):
        c2 = ws.cell(row=r, column=2).value   # обоснование
        c3 = ws.cell(row=r, column=3).value   # наименование
        if c2 is None: continue
        s2 = str(c2); s3 = str(c3 or "")
        if not GNB_PAT.search(s2 + " " + s3): continue
        # суммы в колонках
        vals = {}
        for c in range(4, 12):
            v = ws.cell(row=r, column=c).value
            if isinstance(v, (int, float)):
                vals[f"C{c}"] = float(v)
        rows.append(dict(file=f, row=r, obosn=s2[:60], name=s3[:70], vals=vals))

print(f"строк с ГНБ: {len(rows)}\n")
print("=" * 120)
for x in rows[:40]:
    vv = " ".join(f"{k}={v:,.0f}" for k, v in x["vals"].items())
    print(f"{x['file'][:22]} R{x['row']:<4} {x['obosn'][:34]:<36} {x['name'][:46]}")
    print(f"      {vv}")

# попробуем найти колонку "Всего" — обычно последняя с числами в правой части
print("\n" + "=" * 120)
print("РАСПРЕДЕЛЕНИЕ значений по колонкам (для понимания структуры)")
print("=" * 120)
from collections import Counter
cnt = Counter()
for x in rows:
    for k in x["vals"]:
        cnt[k] += 1
print(dict(cnt))
