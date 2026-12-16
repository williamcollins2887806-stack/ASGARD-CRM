# -*- coding: utf-8 -*-
"""Штамп стр.42 альбома КЛС1 + проверка поворота."""
import fitz, os, sys
sys.stdout.reconfigure(encoding="utf-8")
RD = r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd"
KLS1 = os.path.join(RD, "0441.043.Р.8_1_1.0004.КЛС.111.41403.000-КЛС1 изм.1.pdf")
OUT = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_cmp"
os.makedirs(OUT, exist_ok=True)

d = fitz.open(KLS1)
pg = d[41]
print("стр.42: rect =", pg.rect, "| rotation =", pg.rotation,
      "| mediabox =", pg.mediabox, "| cropbox =", pg.cropbox)
print("изображений:", len(pg.get_images(full=True)))

# рендер всей страницы без масштабирования искажений
pix = pg.get_pixmap(dpi=72)
p = os.path.join(OUT, "p42_full.png")
pix.save(p)
print(f"{p}: {pix.width}x{pix.height}")

# штамп — нижний правый угол в системе координат СТРАНИЦЫ (до поворота)
r = pg.rect
for name, box in [
    ("br", fitz.Rect(r.width * 0.55, r.height * 0.80, r.width, r.height)),
    ("tr", fitz.Rect(r.width * 0.55, 0, r.width, r.height * 0.20)),
]:
    px = pg.get_pixmap(dpi=250, clip=box)
    f = os.path.join(OUT, f"p42_{name}.png")
    px.save(f)
    print(f"{f}: {px.width}x{px.height}")
d.close()
