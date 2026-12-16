"""Вырезает док из скриншота зала и увеличивает — разглядеть иконки."""
import sys
from pathlib import Path
from PIL import Image

src = Path(sys.argv[1])
out = Path(sys.argv[2])
# Док по центру снизу: полоса примерно от 78% до 96% высоты
im = Image.open(src)
w, h = im.size
crop = im.crop((int(w * 0.30), int(h * 0.78), int(w * 0.70), int(h * 0.97)))
scale = 3
crop = crop.resize((crop.width * scale, crop.height * scale), Image.LANCZOS)
crop.save(out)
print(f"{src.name} {im.size} -> {out.name} {crop.size}")
