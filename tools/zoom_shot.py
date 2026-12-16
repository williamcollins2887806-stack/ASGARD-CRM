"""Увеличение конкретного фрагмента скриншота для разглядывания."""
import sys
from PIL import Image

src, out = sys.argv[1], sys.argv[2]
scale = int(sys.argv[3]) if len(sys.argv) > 3 else 6
im = Image.open(src)
crop = im.resize((im.width * scale, im.height * scale), Image.LANCZOS)
crop.save(out)
print(f"{im.size} x{scale} -> {crop.size}")
