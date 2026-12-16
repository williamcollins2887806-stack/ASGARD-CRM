# -*- coding: utf-8 -*-
"""Сметы Газпрома: ВЗиС, городок, зимнее, вахта. И сводная ресурсов ГПР2."""
import zipfile, re, sys, io
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
names = z.namelist()
print(f"Файлов в архиве: {len(names)}")

KEY = ["ВЗиС","городок","посел","вахт","зимн","проживан","питани","столов"]
found = {k: [] for k in KEY}

for n in names:
    if not n.lower().endswith((".xml",".gsfx",".txt")): continue
    try:
        raw = z.read(n).decode("utf-8", "ignore")
    except Exception:
        continue
    low = raw.lower()
    for k in KEY:
        if k.lower() in low:
            found[k].append(n)

print("\n" + "="*100)
for k in KEY:
    print(f"«{k}»: {len(found[k])} файлов")
    for n in found[k][:4]:
        print(f"    {n}")

# ищем в XML
print("\n" + "#"*100)
print("# ПОИСК В СОДЕРЖИМОМ")
print("#"*100)
for n in names:
    if not n.lower().endswith((".xml",".gsfx")): continue
    raw = z.read(n).decode("utf-8","ignore")
    for kw in ["Временные здания","ВЗиС","вахтов","проживан","зимних условий","зимнее удорож"]:
        for m in re.finditer(kw, raw, re.I):
            s = raw[max(0,m.start()-200):m.start()+400]
            s = re.sub(r"<[^>]+>"," ", s)
            s = re.sub(r"\s+"," ", s).strip()
            if len(s) > 30:
                print(f"\n[{n}] «{kw}»")
                print(f"  {s[:380]}")
                break
        else:
            continue
        break
