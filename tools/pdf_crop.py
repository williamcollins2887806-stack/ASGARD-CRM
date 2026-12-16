import sys, os
import fitz

src = sys.argv[1]
outdir = sys.argv[2]
dpi = int(sys.argv[3])
page_no = int(sys.argv[4])
# crop in fractional coords: x0 y0 x1 y1
x0, y0, x1, y1 = [float(v) for v in sys.argv[5:9]]
os.makedirs(outdir, exist_ok=True)
doc = fitz.open(src)
page = doc[page_no - 1]
r = page.rect
clip = fitz.Rect(r.x0 + r.width * x0, r.y0 + r.height * y0,
                 r.x0 + r.width * x1, r.y0 + r.height * y1)
pix = page.get_pixmap(matrix=fitz.Matrix(dpi / 72, dpi / 72), clip=clip)
p = os.path.join(outdir, f"crop_p{page_no}_{int(x0*100)}_{int(y0*100)}_{int(x1*100)}_{int(y1*100)}.png")
pix.save(p)
print(p, pix.width, pix.height)
