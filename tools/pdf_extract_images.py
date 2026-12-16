import sys, os
import fitz

src = sys.argv[1]
outdir = sys.argv[2]
prefix = sys.argv[3]
doc = fitz.open(src)
os.makedirs(outdir, exist_ok=True)
for pno in range(len(doc)):
    page = doc[pno]
    imgs = page.get_images(full=True)
    for k, im in enumerate(imgs):
        xref = im[0]
        d = doc.extract_image(xref)
        ext = d["ext"]
        p = os.path.join(outdir, f"{prefix}_p{pno+1}_{k}.{ext}")
        with open(p, "wb") as f:
            f.write(d["image"])
        print(p, d["width"], d["height"])
