import sys, io, os
import fitz
import pytesseract
from PIL import Image

pytesseract.pytesseract.tesseract_cmd = r"C:\Program Files\Tesseract-OCR\tesseract.exe"

path = sys.argv[1]
out = sys.argv[2] if len(sys.argv) > 2 else None
lang = "rus+eng"

doc = fitz.open(path)
chunks = []
for i, page in enumerate(doc):
    txt = page.get_text().strip()
    if len(txt) > 40:
        chunks.append(f"=== PAGE {i+1} (text layer) ===\n{txt}")
        continue
    zoom = 300 / 72
    pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom))
    img = Image.open(io.BytesIO(pix.tobytes("png")))
    t = pytesseract.image_to_string(img, lang=lang, config="--psm 6")
    chunks.append(f"=== PAGE {i+1} (OCR) ===\n{t}")

result = "\n\n".join(chunks)
if out:
    with open(out, "w", encoding="utf-8") as f:
        f.write(result)
    print("written", out, len(result))
else:
    sys.stdout.reconfigure(encoding="utf-8")
    print(result)
