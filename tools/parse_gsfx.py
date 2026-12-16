import os, sys, zipfile, re, json
sys.stdout.reconfigure(encoding="utf-8")

D = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы"
ROOT = D
SMR = os.path.join(D, "смр")

def read_props(p):
    z = zipfile.ZipFile(p)
    props = z.read("Properties.txt").decode("cp1251", errors="replace")
    d = {}
    for line in props.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    return d

def num(s):
    if not s: return None
    s = str(s).replace(" ", "").replace(",", ".")
    try: return float(s)
    except: return None

rows = []
for folder, files in (("корень", ROOT), ("смр", SMR)):
    for f in sorted(os.listdir(files)):
        if not f.endswith(".gsfx"): continue
        p = os.path.join(files, f)
        try:
            d = read_props(p)
            rows.append(dict(
                folder=folder, file=f,
                loc=d.get("Attribs.LocNum", ""),
                reg=d.get("Attribs.RegNum", ""),
                name=d.get("Attribs.ObjName", ""),
                con=d.get("Attribs.ConName", ""),
                desc=d.get("Attribs.Description", ""),
                total=num(d.get("Total")),
            ))
        except Exception as e:
            print("ERR", f, e)

print(f"всего gsfx: {len(rows)}")
print("\n" + "=" * 120)
print("СМЕТЫ С СУММАМИ")
print("=" * 120)
print(f"{'Папка':<8}{'Шифр':<22}{'Сумма':>18}  {'Наименование'}")
print("-" * 120)
T = 0.0
n_with = 0
for x in sorted(rows, key=lambda r: (r["folder"], r["loc"])):
    t = x["total"]
    mark = ""
    if t:
        T += t
        n_with += 1
    else:
        mark = "  (нет Total)"
    print(f"{x['folder']:<8}{x['loc']:<22}{(t or 0):>18,.2f}  {x['desc'][:52] or x['name'][:52]}{mark}")
print("-" * 120)
print(f"{'ИТОГО':<8}{'':<22}{T:>18,.2f}   (смет с суммой: {n_with} из {len(rows)})")

out = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_gp_gsfx.json"
with open(out, "w", encoding="utf-8") as fh:
    json.dump(dict(rows=rows, total=T), fh, ensure_ascii=False, indent=2)
print(f"\nwrote {out}")
