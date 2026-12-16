"""Вырезает правую часть шапки (где кнопки) и увеличивает."""
import sys
from PIL import Image

src = sys.argv[1]
out = sys.argv[2]
im = Image.open(src)
w, h = im.size
# кнопки прижаты вправо — берём последние 45% ширины
crop = im.crop((int(w * 0.55), 0, w, h))
crop = crop.resize((crop.width * 2, crop.height * 2), Image.LANCZOS)
crop.save(out)
print(f"{im.size} -> {crop.size}")
