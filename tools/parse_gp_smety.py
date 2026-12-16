import os, sys, re, json
sys.stdout.reconfigure(encoding="utf-8")
from openpyxl import load_workbook

D = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы"
EX = os.path.join(D, "смр", "ексель")

import warnings
warnings.filterwarnings("ignore")

rows = []
for f in sorted(os.listdir(EX)):
    if not f.endswith(".xlsx"):
        continue
    p = os.path.join(EX, f)
    wb = load_workbook(p, data_only=True)
    ws = wb[wb.sheetnames[0]]
    # ищем шапку
    info = dict(file=f, cost=None, build=None, mont=None, fot=None,
                trud=None, mech=None, obj=None)
    for r in range(1, 40):
        a = ws.cell(row=r, column=2).value
        if a is None:
            continue
        s = str(a)
        v = ws.cell(row=r, column=5).value
        val = float(v) if isinstance(v, (int, float)) else None
        if val is None:
            continue
        if "Сметная стоимость" in s and val > 1000:
            info["cost"] = val
        elif "строительных работ" in s:
            info["build"] = val
        elif "монтажных работ" in s:
            info["mont"] = val
        elif "оплату труда" in s:
            info["fot"] = val
        elif "рудоемкость" in s and "еханизатор" not in s:
            info["trud"] = val
        elif "еханизатор" in s:
            info["mech"] = val
    # наименование объекта
    nm = ws.cell(row=13, column=1).value
    if nm:
        info["obj"] = str(nm)[:110]
    rows.append(info)

print(f"смет: {len(rows)}\n")
print(f"{'Файл':<42}{'Стоимость':>16}{'Стр.раб':>14}{'Монтаж':>13}{'ФОТ':>13}{'Труд':>10}{'Механ':>10}")
print("-" * 118)
T = dict(cost=0, build=0, mont=0, fot=0, trud=0, mech=0)
for x in rows:
    print(f"{x['file'][:40]:<42}"
          f"{(x['cost'] or 0):>16,.0f}{(x['build'] or 0):>14,.0f}"
          f"{(x['mont'] or 0):>13,.0f}{(x['fot'] or 0):>13,.0f}"
          f"{(x['trud'] or 0):>10,.1f}{(x['mech'] or 0):>10,.1f}")
    for k in T:
        if x[k]: T[k] += x[k]
print("-" * 118)
print(f"{'ИТОГО':<42}{T['cost']:>16,.0f}{T['build']:>14,.0f}{T['mont']:>13,.0f}"
      f"{T['fot']:>13,.0f}{T['trud']:>10,.1f}{T['mech']:>10,.1f}")

out = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_gp_smetы.json"
with open(out, "w", encoding="utf-8") as fh:
    json.dump(dict(rows=rows, totals=T), fh, ensure_ascii=False, indent=2)
print(f"\nwrote {out}")
