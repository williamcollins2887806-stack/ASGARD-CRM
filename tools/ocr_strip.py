import sys, io
import fitz
import pytesseract
from PIL import Image, ImageOps, ImageFilter

pytesseract.pytesseract.tesseract_cmd = r"C:\Program Files\Tesseract-OCR\tesseract.exe"
sys.stdout.reconfigure(encoding="utf-8")

src = sys.argv[1]
dpi = int(sys.argv[2])
page_no = int(sys.argv[3])
y_start = float(sys.argv[4])
y_end = float(sys.argv[5])
step = float(sys.argv[6])
x0, x1 = float(sys.argv[7]), float(sys.argv[8])

doc = fitz.open(src)
page = doc[page_no - 1]
r = page.rect

y = y_start
while y < y_end:
    clip = fitz.Rect(r.x0 + r.width * x0, r.y0 + r.height * y,
                     r.x0 + r.width * x1, r.y0 + r.height * min(y + step, y_end))
    pix = page.get_pixmap(matrix=fitz.Matrix(dpi / 72, dpi / 72), clip=clip)
    img = Image.open(io.BytesIO(pix.tobytes("png"))).convert("L")
    img = ImageOps.autocontrast(img)
    img = img.resize((img.width * 2, img.height * 2), Image.LANCZOS)
    txt = pytesseract.image_to_string(img, lang="rus+eng", config="--psm 7")
    txt = " ".join(txt.split())
    print(f"y={y:.3f} | {txt}")
    y += step
