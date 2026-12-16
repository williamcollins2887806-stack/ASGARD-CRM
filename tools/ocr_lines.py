import sys
import pytesseract
from PIL import Image

pytesseract.pytesseract.tesseract_cmd = r"C:\Program Files\Tesseract-OCR\tesseract.exe"
sys.stdout.reconfigure(encoding="utf-8")

path = sys.argv[1]
y0 = float(sys.argv[2])
y1 = float(sys.argv[3])
n = int(sys.argv[4])
scale = float(sys.argv[5]) if len(sys.argv) > 5 else 4.0

im = Image.open(path)
W, H = im.size
top = int(H * y0)
bot = int(H * y1)
band = (bot - top) / n
for i in range(n):
    a = int(top + band * i)
    b = int(top + band * (i + 1))
    cr = im.crop((0, a, W, b))
    cr = cr.resize((int(cr.width * scale), int(cr.height * scale)), Image.LANCZOS)
    t = pytesseract.image_to_string(cr, lang="rus+eng", config="--psm 7")
    t = " ".join(t.split())
    frac = (a + band / 2) / H
    print(f"{frac:.4f} | {t}")
