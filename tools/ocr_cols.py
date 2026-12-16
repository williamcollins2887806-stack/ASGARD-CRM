import sys, io, re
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
scale = dpi / 72
data = pytesseract.image_to_data(img, lang="rus+eng", config="--psm 6",
                                output_type=pytesseract.Output.DICT)
tokens = []
n = len(data["text"])
for i in range(n):
    t = data["text"][i].strip()
    if not t:
        continue
    tokens.append((data["top"][i], data["left"][i], t))
tokens.sort()
rows = []
for top, left, t in tokens:
    if rows and abs(top - rows[-1][0]) < 22:
        rows[-1][1].append((left, t))
    else:
        rows.append([top, [(left, t)]])
for top, items in rows:
    items.sort()
    parts = []
    for left, t in items:
        xfrac = (left / scale) / clip.width
        parts.append(f"[{xfrac:.2f}]{t}")
    print(f"y={top/scale/clip.height:.3f} " + " ".join(parts))
