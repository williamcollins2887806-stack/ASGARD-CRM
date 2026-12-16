import sys, io
import fitz
import pytesseract
from PIL import Image, ImageOps

pytesseract.pytesseract.tesseract_cmd = r"C:\Program Files\Tesseract-OCR\tesseract.exe"
sys.stdout.reconfigure(encoding="utf-8")

src = sys.argv[1]
dpi = int(sys.argv[2])
page_no = int(sys.argv[3])
x0, y0, x1, y1 = [float(v) for v in sys.argv[4:8]]

doc = fitz.open(src)
page = doc[page_no - 1]
r = page.rect
clip = fitz.Rect(r.x0 + r.width * x0, r.y0 + r.height * y0,
                 r.x0 + r.width * x1, r.y0 + r.height * y1)
pix = page.get_pixmap(matrix=fitz.Matrix(dpi / 72, dpi / 72), clip=clip)
img = Image.open(io.BytesIO(pix.tobytes("png"))).convert("L")
img = ImageOps.autocontrast(img)
data = pytesseract.image_to_data(img, lang="rus+eng", config="--psm 6",
                                output_type=pytesseract.Output.DICT)

rows = {}
n = len(data["text"])
for i in range(n):
    txt = data["text"][i].strip()
    if not txt:
        continue
    key = round((data["top"][i] + data["height"][i] / 2) / 18)
    rows.setdefault(key, []).append((data["left"][i], txt))

for key in sorted(rows):
    items = sorted(rows[key])
    line = " | ".join(f"{t}" for _, t in items)
    print(f"{key:4d}  {line}")
