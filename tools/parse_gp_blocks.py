import os, sys, json, re, warnings
sys.stdout.reconfigure(encoding="utf-8")
warnings.filterwarnings("ignore")
from openpyxl import load_workbook
from decimal import Decimal as D

EX = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы\смр\ексель"

rows = []
for f in sorted(os.listdir(EX)):
    if not f.endswith(".xlsx"): continue
    p = os.path.join(EX, f)
    wb = load_workbook(p, data_only=True)
    ws = wb[wb.sheetnames[0]]
    info = dict(file=f, cost=0, build=0, mont=0, fot=0, trud=0, mech=0, name="", num="")
    for r in range(1, 40):
        a = ws.cell(row=r, column=2).value
        if a is None: continue
        s = str(a); v = ws.cell(row=r, column=5).value
        val = float(v) if isinstance(v, (int, float)) else None
        if val is None: continue
        if "Сметная стоимость" in s and val > 1000: info["cost"] = val
        elif "строительных работ" in s: info["build"] = val
        elif "монтажных работ" in s: info["mont"] = val
        elif "оплату труда" in s: info["fot"] = val
        elif "рудоемкость" in s and "еханизатор" not in s: info["trud"] = val
        elif "еханизатор" in s: info["mech"] = val
    nm = ws.cell(row=13, column=1).value
    if nm: info["name"] = str(nm)
    # шифр из имени файла: "5-1-1Р"
    m = re.search(r"\d{8}\s+(\S+)", f)
    if m: info["num"] = m.group(1)
    rows.append(info)

# --- сгруппировать по КЛС
def kls_of(name):
    m = re.search(r"\((КЛС\d+)\)", name)
    return m.group(1) if m else "?"

groups = {}
for x in rows:
    k = kls_of(x["name"])
    typ = "кабель" if "КАБЕЛЬНЫЕ" in x["name"] else ("земляные" if "ЗЕМЛЯНЫЕ" in x["name"] else "?")
    groups.setdefault(k, dict(kls=k, kab=D("0"), zem=D("0"), kab_t=D("0"), zem_t=D("0"),
                              kab_m=D("0"), zem_m=D("0"), kab_fot=D("0"), zem_fot=D("0")))
    g = groups[k]
    if typ == "кабель":
        g["kab"] += D(str(x["cost"])); g["kab_t"] += D(str(x["trud"]))
        g["kab_m"] += D(str(x["mech"])); g["kab_fot"] += D(str(x["fot"]))
    elif typ == "земляные":
        g["zem"] += D(str(x["cost"])); g["zem_t"] += D(str(x["trud"]))
        g["zem_m"] += D(str(x["mech"])); g["zem_fot"] += D(str(x["fot"]))

print("=" * 118)
print("СМР ПО УЧАСТКАМ КЛС (цены 01.01.2025, без НДС)")
print("=" * 118)
print(f"{'КЛС':<8}{'Кабель, ₽':>16}{'Земляные, ₽':>16}{'ВСЕГО СМР':>16}"
      f"{'Труд каб':>10}{'Труд зем':>10}{'Маш каб':>10}{'Маш зем':>10}")
print("-" * 118)
T = dict(kab=D("0"), zem=D("0"), kt=D("0"), zt=D("0"), km=D("0"), zm=D("0"))
for k in sorted(groups, key=lambda s: int(s[3:]) if s[3:].isdigit() else 99):
    g = groups[k]
    print(f"{k:<8}{g['kab']:>16,.0f}{g['zem']:>16,.0f}{g['kab']+g['zem']:>16,.0f}"
          f"{g['kab_t']:>10,.0f}{g['zem_t']:>10,.0f}{g['kab_m']:>10,.0f}{g['zem_m']:>10,.0f}")
    for a, b in (("kab", "kab"), ("zem", "zem"), ("kt", "kab_t"), ("zt", "zem_t"),
                 ("km", "kab_m"), ("zm", "zem_m")):
        T[a] += g[b]
print("-" * 118)
print(f"{'ИТОГО':<8}{T['kab']:>16,.0f}{T['zem']:>16,.0f}{T['kab']+T['zem']:>16,.0f}"
      f"{T['kt']:>10,.0f}{T['zt']:>10,.0f}{T['km']:>10,.0f}{T['zm']:>10,.0f}")
print()
ALL_T = T['kt'] + T['zt']; ALL_M = T['km'] + T['zm']
print(f"Трудоёмкость СМР:  рабочих {ALL_T:,.0f} чел-ч + механизаторов {ALL_M:,.0f} = {ALL_T+ALL_M:,.0f} чел-ч")
print(f"Стоимость СМР:     {T['kab']+T['zem']:,.2f} руб")
print(f"ФОТ:               {sum((D(str(x['fot'])) for x in rows), D('0')):,.2f} руб")

# --- остальные блоки
print("\n" + "=" * 118)
print("ОСТАЛЬНЫЕ БЛОКИ (из 58 корневых смет)")
print("=" * 118)
G = json.load(open(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_gp_gsfx.json", encoding="utf-8"))
cats = {}
for x in G["rows"]:
    if x["folder"] != "корень": continue
    d = x["desc"] or x["name"]
    if "ТЕХНИЧЕСКАЯ РЕКУЛЬТИВАЦИЯ" in d: key = "Техническая рекультивация"
    elif "БИОЛОГИЧЕСКАЯ РЕКУЛЬТИВАЦИЯ" in d: key = "Биологическая рекультивация"
    elif "ОСНОВНЫЕ МАТЕРИАЛЫ" in d: key = "Основные материалы поставки подрядчика"
    elif "ПРОЧИЕ МТР" in d: key = "Прочие МТР поставки подрядчика"
    elif "ОБОРУДОВАНИЕ" in d: key = "Оборудование поставки подрядчика"
    else: key = "Прочее"
    cats.setdefault(key, [D("0"), 0])
    cats[key][0] += D(str(x["total"])); cats[key][1] += 1
tot_c = D("0")
for k, (v, cnt) in sorted(cats.items(), key=lambda t: -t[1][0]):
    print(f"  {k:<44} {v:>18,.2f}  ({cnt} смет)")
    tot_c += v
print(f"  {'ИТОГО корневые':<44} {tot_c:>18,.2f}")

GRAND = T['kab'] + T['zem'] + tot_c
print(f"\n  СМР по участкам:                    {T['kab']+T['zem']:>18,.2f}")
print(f"  Материалы/оборудование/рекультивация: {tot_c:>17,.2f}")
print(f"  ВСЕГО (цены 01.01.2025):            {GRAND:>18,.2f}")
print(f"\n  Сверка с КП: ИТОГО главы 1-7 в ценах 01.01.2025 = 430 378,86 тыс. руб")
print(f"  Совпадение: {'ДА' if abs(float(GRAND) - 430378860.20) < 1 else 'НЕТ (' + f'{float(GRAND):,.2f}' + ')'}")

out = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_gp_summary.json"
with open(out, "w", encoding="utf-8") as fh:
    json.dump(dict(
        smr_rows=[[x["file"], x["num"], x["cost"], x["build"], x["mont"],
                   x["fot"], x["trud"], x["mech"], x["name"]] for x in rows],
        groups={k: {kk: str(vv) for kk, vv in v.items()} for k, v in groups.items()},
        totals=dict(kab=str(T["kab"]), zem=str(T["zem"]), kt=str(T["kt"]), zt=str(T["zt"]),
                    km=str(T["km"]), zm=str(T["zm"]),
                    smr=str(T["kab"] + T["zem"]), other=str(tot_c), grand=str(GRAND),
                    trud_all=str(ALL_T), mech_all=str(ALL_M)),
        cats={k: [str(v[0]), v[1]] for k, v in cats.items()},
    ), fh, ensure_ascii=False, indent=2)
print(f"\nwrote {out}")
