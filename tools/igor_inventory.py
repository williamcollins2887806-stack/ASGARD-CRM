# -*- coding: utf-8 -*-
"""Инвентаризация всех файлов от Игоря по тендеру Бованенково ВОЛС."""
import os, sys, hashlib
sys.stdout.reconfigure(encoding="utf-8")

CANDS = [
    r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы",
    r"C:\Users\Nikita-ASGARD\Desktop\Тендер Бованенково ВОЛС",
    r"C:\Users\Nikita-ASGARD\Downloads",
]

KEY = ["бованенк", "саратов", "схема движения", "сводная ресурсы",
       "затратная часть", "сметы", "кп 11 402", "пос", "рд.zip",
       "гпр", "амс-40", "гсп"]

def scan(root, depth=0):
    out = []
    if depth > 2 or not os.path.isdir(root):
        return out
    try:
        for e in os.scandir(root):
            if e.is_file():
                low = e.name.lower()
                if any(k in low for k in KEY) and e.stat().st_size > 1000:
                    out.append((e.path, e.stat().st_size, e.stat().st_mtime))
            elif depth < 2 and "node_modules" not in e.name.lower():
                out += scan(e.path, depth + 1)
    except PermissionError:
        pass
    return out

allf = []
for c in CANDS:
    allf += scan(c, 0)

seen = set()
print("=" * 112)
print("ФАЙЛЫ ПО ТЕНДЕРУ БОВАНЕНКО ВОЛС")
print("=" * 112)
print(f"{'размер':>12}  файл")
print("-" * 112)
for path, size, mt in sorted(allf, key=lambda x: -x[1]):
    if path in seen:
        continue
    seen.add(path)
    in_dl = "Downloads" in path
    mark = "" if in_dl else "  [рабочий]"
    print(f"{size/1024/1024:>10,.2f}MB  {path}{mark}")
print("-" * 112)
print(f"всего уникальных: {len(seen)}")
