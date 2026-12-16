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
rowtol = float(sys.argv[8]) if len(sys.argv) > 8 else 14

doc = fitz.open(src)
page = doc[page_no - 1]
r = page.rect
clip = fitz.Rect(r.x0 + r.width * x0, r.y0 + r.height * y0,
                 r.x0 + r.width * x1, r.y0 + r.height * y1)
pix = page.get_pixmap(matrix=fitz.Matrix(dpi / 72, dpi / 72), clip=clip)
img = Image.open(io.BytesIO(pix.tobytes("png"))).convert("L")
img = ImageOps.autocontrast(img)
img = img.resize((int(img.width * 1.6), int(img.height * 1.6)), Image.LANCZOS)

d = pytesseract.image_to_data(img, lang="rus+eng", config="--psm 6",
                              output_type=pytesseract.Output.DICT)
tk = []
for i in range(len(d["text"])):
    t = d["text"][i].strip()
    if not t:
        continue
    tk.append((d["top"][i], d["left"][i], d["width"][i], t))
tk.sort()

rows = []
for top, left, w, t in tk:
    placed = False
    for row in rows:
        if abs(top - row["top"]) <= rowtol:
            row["items"].append((left, t))
            placed = True
            break
    if not placed:
        rows.append({"top": top, "items": [(left, t)]})

W = img.width
for row in rows:
    row["items"].sort()
    xs = " ".join(f"{x/W:.2f}:{t}" for x, t in row["items"])
    print(f"{row['top']/img.height:.3f}  {xs}")
