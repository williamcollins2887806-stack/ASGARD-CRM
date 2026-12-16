import os, sys, zipfile, re
sys.stdout.reconfigure(encoding="utf-8")

D = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\_сметы_гп\Сметы"

def gsfx_info(p):
    try:
        z = zipfile.ZipFile(p)
        props = z.read("Properties.txt").decode("cp1251", errors="replace")
        data = z.read("Data.xml").decode("utf-8", errors="replace")
        d = {}
        for line in props.splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                d[k.strip()] = v.strip()
        return d, data
    except Exception as e:
        return {}, ""

print("=" * 110)
print("КОРЕНЬ Сметы/ — что это за сметы")
print("=" * 110)
root_files = [f for f in os.listdir(D) if f.endswith(".gsfx")]
print(f"файлов: {len(root_files)}\n")
for f in sorted(root_files)[:12]:
    d, data = gsfx_info(os.path.join(D, f))
    print(f"{f[:62]}")
    print(f"    ObjName: {d.get('Attribs.ObjName','')[:80]}")
    # ищем сумму
    m = re.findall(r'<Total[^>]*>([\d.]+)</Total>', data)
    m2 = re.findall(r'TotalCost="([\d.]+)"', data)
    print(f"    Total теги: {m[:3]} | TotalCost: {m2[:3]}")
    print()

print("=" * 110)
print("СМР/ (большие gsfx) — пример структуры")
print("=" * 110)
SMR = os.path.join(D, "смр")
smr_files = [f for f in os.listdir(SMR) if f.endswith(".gsfx")]
print(f"файлов: {len(smr_files)}")
if smr_files:
    p = os.path.join(SMR, sorted(smr_files)[0])
    d, data = gsfx_info(p)
    print(f"\n{sorted(smr_files)[0]}")
    print(f"  ObjName: {d.get('Attribs.ObjName','')[:90]}")
    print(f"  ключи Properties: {list(d.keys())[:12]}")
    print(f"  размер Data.xml: {len(data)}")
    # первые теги
    tags = re.findall(r'<([A-Za-z]+)[ >]', data)[:25]
    print(f"  теги: {tags}")
