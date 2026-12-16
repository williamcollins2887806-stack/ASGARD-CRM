# -*- coding: utf-8 -*-
"""Правильная кодировка cp1251. Городок, зимнее, ВЗиС."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]

docs = []
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    props = inner.read("Properties.txt").decode("cp1251","ignore")
    data = inner.read("Data.xml").decode("cp1251","ignore")
    mt = re.search(r"Total=([\d.]+)", props)
    total = float(mt.group(1)) if mt else 0.0
    docs.append((n, total, data))

print(f"Смет: {len(docs)}  Сумма: {sum(d[1] for d in docs)/1e6:,.1f} млн")

print("\n"+"#"*104)
print("# ЗИМНЕЕ УДОРОЖАНИЕ")
print("#"*104)
wm = collections.Counter()
for n,t,d in docs:
    m = re.search(r'WinterCatalog WinterMode="([^"]*)"', d)
    wm[m.group(1) if m else "нет"] += 1
for k,v in wm.items(): print(f"  WinterMode={k}: {v} смет")

print("\n"+"#"*104)
print("# ГЛАВЫ 8–12 (временные здания, зимнее, вахта)")
print("#"*104)
gl = collections.Counter()
for n,t,d in docs:
    for m in re.finditer(r'<AddZatrGlava Glava="(\d+)"', d):
        gl[m.group(1)] += 1
for k in sorted(gl): print(f"  Глава {k}: {gl[k]} смет")

print("\n"+"#"*104)
print("# КЛЮЧЕВЫЕ СЛОВА")
print("#"*104)
KEY=["ВЗиС","городок","посёлок","поселок","вахтов","проживан","питани","столов",
     "зимн","удорож","перебазир","мобилиз","временн","город"]
agg=collections.Counter()
for n,t,d in docs:
    plain = re.sub(r"<[^>]+>"," ", d); plain = re.sub(r"\s+"," ", plain)
    for k in KEY:
        c=len(re.findall(k, plain, re.I))
        if c: agg[k]+=c
for k in KEY: print(f"  «{k}»: {agg[k]}")

print("\n"+"#"*104)
print("# ЧТО В СМЕТАХ: наименования работ")
print("#"*104)
allnames=collections.Counter()
for n,t,d in docs:
    for nm in re.findall(r'<Name>([^<]{6,150})</Name>', d):
        nm=re.sub(r"\s+"," ",nm).strip()
        allnames[nm]+=1
print(f"Уникальных наименований: {len(allnames)}")
for nm,c in allnames.most_common(30):
    print(f"  [{c:>2}] {nm[:110]}")
