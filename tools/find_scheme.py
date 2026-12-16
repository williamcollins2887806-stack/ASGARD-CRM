# -*- coding: utf-8 -*-
"""Ищу в альбоме КЛС1 изм.1 страницу, соответствующую «Схеме движения колонн»."""
import fitz, hashlib, os, sys
sys.stdout.reconfigure(encoding="utf-8")
RD = r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd"
SCHEME = r"C:\Users\Nikita-ASGARD\Downloads\Схема движения колонн(1).pdf"
KLS1 = os.path.join(RD, "0441.043.Р.8_1_1.0004.КЛС.111.41403.000-КЛС1 изм.1.pdf")

# хэши изображений «Схемы движения колонн»
s = fitz.open(SCHEME)
target = []
for img in s[0].get_images(full=True):
    xref = img[0]
    raw = s.extract_image(xref)
    target.append((xref, raw["width"], raw["height"],
                   hashlib.md5(raw["image"]).hexdigest(), len(raw["image"])))
print("Изображения в «Схеме движения колонн»:")
for t in target:
    print(f"  xref {t[0]}: {t[1]}x{t[2]}, {t[4]:,} байт, md5 {t[3]}")

d = fitz.open(KLS1)
print(f"\nАльбом КЛС1 изм.1: {len(d)} страниц, размер {d[0].rect}")
print("\nИщу совпадение по md5 и по размеру:")
hit = None
for i, pg in enumerate(d):
    for img in pg.get_images(full=True):
        xref = img[0]
        try:
            raw = d.extract_image(xref)
        except Exception:
            continue
        h = hashlib.md5(raw["image"]).hexdigest()
        for t in target:
            if h == t[3]:
                print(f"  ✓ ТОЧНОЕ СОВПАДЕНИЕ: стр. {i+1}, {raw['width']}x{raw['height']}")
                hit = i
            elif abs(raw["width"] - t[1]) < 5 and abs(raw["height"] - t[2]) < 5:
                print(f"  ~ размер совпал: стр. {i+1}, {raw['width']}x{raw['height']}")
print("\nИТОГ:", f"схема колонн = страница {hit+1} альбома КЛС1" if hit is not None
      else "точного совпадения изображения не найдено")
d.close(); s.close()
