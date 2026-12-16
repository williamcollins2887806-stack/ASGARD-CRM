# -*- coding: utf-8 -*-
"""Правильный разбор gsfx: zip -> Properties + Data.xml -> строки."""
import zipfile, io, re, sys, collections
sys.stdout.reconfigure(encoding="utf-8")

Z = r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС\Игорь_исходники\05_Сметы_Газпром_86шт_этап_8.1.1.zip"
z = zipfile.ZipFile(Z)
cand = [n for n in z.namelist() if n.lower().endswith(".gsfx")]
print(f"Смет: {len(cand)}")

tot_all = 0.0
rows = []
for n in cand:
    try:
        inner = zipfile.ZipFile(io.BytesIO(z.read(n)))
        props = inner.read("Properties.txt").decode("utf-8","ignore")
        data = inner.read("Data.xml").decode("utf-8","ignore")
    except Exception as e:
        print(f"  СБОЙ {n}: {e}")
        continue
    mt = re.search(r"Total=([\d.]+)", props)
    total = float(mt.group(1)) if mt else 0.0
    tot_all += total
    rows.append((n, total, data))

print(f"Сумма всех смет: {tot_all:,.2f} руб ({tot_all/1e6:,.1f} млн)")

print("\n" + "#"*104)
print("# ПОИСК КЛЮЧЕВЫХ СЛОВ В ТЕКСТЕ СМЕТ")
print("#"*104)
KEY = ["ВЗиС","город","посел","вахтов","прожив","питани","столов","зимн","удорож",
       "перебазир","мобилиз","временн"]
agg = collections.Counter()
for n, total, data in rows:
    plain = re.sub(r"<[^>]+>"," ", data)
    plain = re.sub(r"\s+"," ", plain)
    for k in KEY:
        c = len(re.findall(k, plain, re.I))
        if c: agg[k] += c

for k in KEY:
    print(f"  «{k}»: {agg[k]}")

print("\n" + "#"*104)
print("# ПЕРВЫЕ 20 СТРОК ОДНОЙ СМЕТЫ (структура)")
print("#"*104)
n, total, data = rows[0]
print(f"\n{n} — Total {total:,.2f}")
# извлекаем наименования
names = re.findall(r'<Name>([^<]{5,140})</Name>', data)
for i, nm in enumerate(names[:25], 1):
    print(f"  {i:>2}. {nm[:120]}")
