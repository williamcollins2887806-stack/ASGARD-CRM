"""Рендер страниц PDF в PNG: посмотреть глазами, что реально печатается."""
import sys
import os
import fitz

pdf_path = sys.argv[1]
out_dir = sys.argv[2] if len(sys.argv) > 2 else "tests/screenshots/pdf-real"
os.makedirs(out_dir, exist_ok=True)

doc = fitz.open(pdf_path)
print(f"страниц: {doc.page_count}")
for i, page in enumerate(doc):
    pix = page.get_pixmap(dpi=130)
    out = os.path.join(out_dir, f"page-{i + 1:02d}.png")
    pix.save(out)
    print(f"{out} ({pix.width}x{pix.height})")
doc.close()
