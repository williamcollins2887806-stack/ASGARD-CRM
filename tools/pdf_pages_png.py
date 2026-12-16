import sys, os
import fitz

src = sys.argv[1]
outdir = sys.argv[2]
dpi = int(sys.argv[3]) if len(sys.argv) > 3 else 200
os.makedirs(outdir, exist_ok=True)
doc = fitz.open(src)
base = os.path.splitext(os.path.basename(src))[0]
for i, page in enumerate(doc):
    pix = page.get_pixmap(matrix=fitz.Matrix(dpi / 72, dpi / 72))
    p = os.path.join(outdir, f"{base}_p{i+1}.png")
    pix.save(p)
    print(p, pix.width, pix.height)
