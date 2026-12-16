import sys, io
import fitz
import pytesseract
from PIL import Image, ImageOps, ImageFilter

pytesseract.pytesseract.tesseract_cmd = r"C:\Program Files\Tesseract-OCR\tesseract.exe"

src = sys.argv[1]
dpi = int(sys.argv[2])
psm = sys.argv[3] if len(sys.argv) > 3 else "6"
page_no = int(sys.argv[4]) if len(sys.argv) > 4 else 1

doc = fitz.open(src)
page = doc[page_no - 1]
pix = page.get_pixmap(matrix=fitz.Matrix(dpi / 72, dpi / 72))
img = Image.open(io.BytesIO(pix.tobytes("png"))).convert("L")
img = ImageOps.autocontrast(img)
img = img.point(lambda x: 0 if x < 160 else 255)
sys.stdout.reconfigure(encoding="utf-8")
print(pytesseract.image_to_string(img, lang="rus+eng", config=f"--psm {psm}"))
