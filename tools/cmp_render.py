# -*- coding: utf-8 -*-
"""Рендер: стр.42 альбома КЛС1 изм.1 vs присланная «Схема движения колонн»."""
import fitz, os, sys
sys.stdout.reconfigure(encoding="utf-8")
RD = r"C:\Users\Nikita-ASGARD\Desktop\Раб. стол\кабель Саратовцы\_rd"
KLS1 = os.path.join(RD, "0441.043.Р.8_1_1.0004.КЛС.111.41403.000-КЛС1 изм.1.pdf")
OUT = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_cmp"
os.makedirs(OUT, exist_ok=True)

d = fitz.open(KLS1)
pg = d[41]                       # стр. 42
pix = pg.get_pixmap(dpi=110)
a = os.path.join(OUT, "album_p42.png")
pix.save(a)
print(f"{a}  {pix.width}x{pix.height}")

# штамп чертежа — правый нижний угол, крупно
r = pg.rect
stamp = fitz.Rect(r.width * 0.62, r.height * 0.78, r.width, r.height)
pix2 = pg.get_pixmap(dpi=300, clip=stamp)
b = os.path.join(OUT, "album_p42_stamp.png")
pix2.save(b)
print(f"{b}  {pix2.width}x{pix2.height}")
d.close()

# присланная схема — верхний левый угол (заголовок/штамп)
s = fitz.open(r"C:\Users\Nikita-ASGARD\Downloads\Схема движения колонн(1).pdf")
p0 = s[0]
rect = p0.rect
crop = fitz.Rect(0, 0, rect.width * 0.42, rect.height * 0.16)
pix3 = p0.get_pixmap(dpi=200, clip=crop)
c = os.path.join(OUT, "scheme_head.png")
pix3.save(c)
print(f"{c}  {pix3.width}x{pix3.height}")
s.close()
