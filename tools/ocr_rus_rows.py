import sys
import pytesseract
from PIL import Image

pytesseract.pytesseract.tesseract_cmd = r"C:\Program Files\Tesseract-OCR\tesseract.exe"
sys.stdout.reconfigure(encoding="utf-8")

path = sys.argv[1]
y0, y1 = float(sys.argv[2]), float(sys.argv[3])
scale = float(sys.argv[4]) if len(sys.argv) > 4 else 3.0

im = Image.open(path)
W, H = im.size
cr = im.crop((0, int(H * y0), W, int(H * y1)))
cr = cr.resize((int(cr.width * scale), int(cr.height * scale)), Image.LANCZOS)
d = pytesseract.image_to_data(cr, lang="rus+eng", config="--psm 6",
                              output_type=pytesseract.Output.DICT)
rows = {}
for i in range(len(d["text"])):
    t = d["text"][i].strip()
    if not t:
        continue
    key = round(d["top"][i] / 26)
    rows.setdefault(key, []).append((d["left"][i], t))
for k in sorted(rows):
    items = sorted(rows[k])
    line = " | ".join(t for _, t in items)
    print(f"{k:4d} {line}")
