import os, sys, re, warnings, json
sys.stdout.reconfigure(encoding="utf-8")
warnings.filterwarnings("ignore")
from openpyxl import load_workbook
from decimal import Decimal as D

EX = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы\смр\ексель"

# ГНБ у Газпрома: 04-01-086-03 = устройство закрытого подземного перехода ГНБ
# 04-01-079/080 = монтаж/демонтаж установки
GNB_SET = ("04-01-086", "04-01-079", "04-01-080")

def is_gnb(s):
    return any(k in s for k in GNB_SET)

total_gnb = D("0")
total_gnb_trud = D("0")
detail = []
zm = {"count": 0, "cost": D("0")}

for f in sorted(os.listdir(EX)):
    if not f.endswith(".xlsx"): continue
    wb = load_workbook(os.path.join(EX, f), data_only=True)
    ws = wb[wb.sheetnames[0]]
    f_gnb = D("0")
    for r in range(1, ws.max_row + 1):
        c2 = ws.cell(row=r, column=2).value
        if c2 is None: continue
        s2 = str(c2)
        if not is_gnb(s2): continue
        # C10 = всего стоимость позиции (проверено выше)
        v = ws.cell(row=r, column=10).value
        if isinstance(v, (int, float)) and v > 100:
            f_gnb += D(str(v))
    if f_gnb > 0:
        detail.append((f, f_gnb))
        total_gnb += f_gnb

print("=" * 110)
print("ГНБ В СМЕТАХ ГАЗПРОМА (ГЭСН04-01-086-03 + монтаж/демонтаж 04-01-079/080)")
print("=" * 110)
for f, v in detail:
    print(f"  {f[:48]:<50}{v:>18,.0f}")
print("-" * 110)
print(f"  {'ИТОГО ГНБ':<50}{total_gnb:>18,.0f}")
print(f"\n  В ценах 01.01.2025 (как в сметах)")
print(f"  В ценах 2027 (индекс 1,35 к 2025 → оценка): {total_gnb * D('1.35'):,.0f}")

# --- зимник
print("\n" + "=" * 110)
print("ЗИМНИК В СМЕТАХ ГАЗПРОМА")
print("=" * 110)
zm_kw = ("автозим", "зимн", "снег", "ледов", "переправ", "наморажив")
found = {}
for f in sorted(os.listdir(EX)):
    if not f.endswith(".xlsx"): continue
    wb = load_workbook(os.path.join(EX, f), data_only=True)
    ws = wb[wb.sheetnames[0]]
    for r in range(1, ws.max_row + 1):
        c3 = ws.cell(row=r, column=3).value
        if c3 is None: continue
        s3 = str(c3).lower()
        for kw in zm_kw:
            if kw in s3:
                v = ws.cell(row=r, column=10).value
                found.setdefault(kw, []).append((f[:30], r, str(c3)[:56],
                                                 v if isinstance(v, (int, float)) else 0))
if not found:
    print("  НЕ НАЙДЕНО НИ ОДНОЙ ПОЗИЦИИ по зимнику, снегу, ледовым переправам")
else:
    for kw, items in found.items():
        print(f"\n  [{kw}] — {len(items)} позиций")
        for it in items[:6]:
            print(f"    {it[0]:<32} R{it[1]:<5} {it[2][:44]:<46} {it[3]:>14,.0f}")

# --- ГНБ метры
print("\n" + "=" * 110)
print("СКОЛЬКО МЕТРОВ ГНБ В СМЕТАХ ГАЗПРОМА")
print("=" * 110)
total_m = D("0")
by_file = []
for f in sorted(os.listdir(EX)):
    if not f.endswith(".xlsx"): continue
    wb = load_workbook(os.path.join(EX, f), data_only=True)
    ws = wb[wb.sheetnames[0]]
    fm = D("0")
    for r in range(1, ws.max_row + 1):
        c2 = ws.cell(row=r, column=2).value
        if c2 is None or "04-01-086" not in str(c2): continue
        # C8 = количество
        q = ws.cell(row=r, column=8).value
        if isinstance(q, (int, float)):
            fm += D(str(q))
    if fm > 0:
        by_file.append((f, fm))
        total_m += fm
for f, m in by_file:
    print(f"  {f[:48]:<50}{m:>10,.0f} м")
print("-" * 110)
print(f"  {'ИТОГО ПРОХОДКИ':<50}{total_m:>10,.0f} м")
print(f"  У нас (ПОС табл. 8.5): 4 778 м")
print(f"  Разница: {total_m - D('4778'):,.0f} м")

out = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_gp_gnb.json"
with open(out, "w", encoding="utf-8") as fh:
    json.dump(dict(total_gnb=str(total_gnb), total_m=str(total_m),
                   detail=[[a, str(b)] for a, b in detail],
                   by_file=[[a, str(b)] for a, b in by_file],
                   zim_found={k: len(v) for k, v in found.items()}), fh, ensure_ascii=False, indent=2)
print(f"\nwrote {out}")
