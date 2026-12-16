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
img = img.point(lambda x: 0 if x < 150 else 255)
img = img.resize((img.width * 2, img.height * 2), Image.LANCZOS)

for psm in (4, 6, 11):
    txt = pytesseract.image_to_string(
        img, lang="eng", config=f"--psm {psm} -c tessedit_char_whitelist=0123456789.,%()-")
    lines = [re.sub(r"\s+", " ", l).strip() for l in txt.splitlines()]
    lines = [l for l in lines if l]
    print(f"--- psm {psm} ---")
    for l in lines:
        print("   ", l)
