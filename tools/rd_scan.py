# -*- coding: utf-8 -*-
"""Ищу в рабочей документации Газпрома упоминания «колонн», «схема движения» и проверяю, сканы ли."""
import fitz, os, re, sys
sys.stdout.reconfigure(encoding="utf-8")
ROOT = r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd"
files = []
for dp, _, fn in os.walk(ROOT):
    for f in fn:
        if f.lower().endswith(".pdf"):
            files.append(os.path.join(dp, f))

print("PDF в архиве:", len(files))
KWS = ["схема движения", "движения колонн", "траншеекопат", "просеянной земли",
       "постели из просеянной"]
found = {}
for p in files:
    try:
        d = fitz.open(p)
    except Exception as e:
        print("  ОШИБКА", os.path.basename(p), e)
        continue
    txt_all = ""
    imgs = 0
    for pg in d:
        txt_all += pg.get_text()
        imgs += len(pg.get_images())
    name = os.path.basename(p)
    if not txt_all.strip():
        print(f"  [скан, без текста] {name[:64]:<66} стр.{len(d):>3} изобр.{imgs:>4}")
    for k in KWS:
        if re.search(k, txt_all, re.I):
            found.setdefault(k, []).append(name)
    d.close()

print("\n" + "=" * 100)
print("НАЙДЕННЫЕ УПОМИНАНИЯ В РД ГАЗПРОМА")
print("=" * 100)
if not found:
    print("  НИ ОДНОГО. Схемы движения колонн в рабочей документации нет.")
for k, v in found.items():
    print(f"  «{k}»: {v}")
