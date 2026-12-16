# -*- coding: utf-8 -*-
"""ГНБ: сколько переходов в сметах и что ещё в этапе 8.1.1."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]
docs=[]
for n in cand:
    inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
    props = inner.read("Properties.txt").decode("cp1251","ignore")
    data  = inner.read("Data.xml").decode("cp1251","ignore")
    mt = re.search(r"Total=([\d.]+)", props)
    docs.append((n, float(mt.group(1)) if mt else 0.0, data))

print("="*100)
print("ГНБ В СМЕТАХ: КАКИЕ ПЕРЕХОДЫ")
print("="*100)
chaps=collections.Counter()
for n,t,d in docs:
    for m in re.finditer(r'<Chapter Caption="([^"]*ГНБ[^"]*)"', d):
        chaps[m.group(1).strip()]+=1
for c,k in sorted(chaps.items()):
    print(f"  [{k}] {c}")

print(f"\nУникальных глав ГНБ: {len(chaps)}")

print("\n"+"="*100)
print("ГЛАВЫ: НЕТ ЛИ ЛИШНЕГО (ЛЭП, ДОРОГИ, УЗЛЫ)")
print("="*100)
allc=collections.Counter()
for n,t,d in docs:
    for m in re.finditer(r'<Chapter Caption="([^"]{3,80})"', d):
        allc[m.group(1).strip()]+=1
KEY=["дорог","ЛЭП","электропередач","свайн","кранов","узел","благоустрой","связь","радиорел","рельеф"]
for k in KEY:
    hits=[(c,n) for c,n in allc.items() if k.lower() in c.lower()]
    print(f"\n  «{k}»: {sum(n for _,n in hits)} глав")
    for c,n in hits[:4]: print(f"      [{n}] {c[:65]}")
