# -*- coding: utf-8 -*-
"""Полный разбор смет: главы, позиции, цены. Ищу городок/зимнее/вахту."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

docs=[]
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    props = inner.read("Properties.txt").decode("cp1251","ignore")
    data = inner.read("Data.xml").decode("cp1251","ignore")
    mt = re.search(r"Total=([\d.]+)", props)
    total = float(mt.group(1)) if mt else 0.0
    docs.append((n,total,data))

# ---- главы
print("="*112)
print("ГЛАВЫ ПО ВСЕМ СМЕТАМ")
print("="*112)
chaps=collections.Counter()
for n,t,d in docs:
    for m in re.finditer(r'<Chapter Caption="([^"]{2,120})"', d):
        chaps[m.group(1).strip()[:110]] += 1
for c,k in chaps.most_common(40):
    print(f"  [{k:>2}] {c}")

# ---- все наименования позиций
allpos=collections.Counter()
for n,t,d in docs:
    for m in re.finditer(r'<Position Caption="([^"]{5,200})"', d):
        allpos[m.group(1).strip()[:190]] += 1
print(f"\nУникальных позиций: {len(allpos)}")

print("\n"+"="*112)
print("ПОИСК ГОРОДОК / ЗИМНЕЕ / ВАХТА / ПРОЖИВАНИЕ")
print("="*112)
KEY=["зимник","ВЗиС","городок","посел","вахтов","прожив","питани","столов",
     "зимн","удорож","перебазир","мобилиз","вагон","бытов","временн"]
hits=collections.defaultdict(list)
for nm in allpos:
    low=nm.lower()
    for k in KEY:
        if k.lower() in low:
            hits[k].append(nm)
for k in KEY:
    print(f"\n  «{k}»: {len(hits[k])}")
    for h in hits[k][:6]: print(f"      • {h[:130]}")
