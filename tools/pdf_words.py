import sys
import fitz

sys.stdout.reconfigure(encoding="utf-8")
doc = fitz.open(sys.argv[1])
pages = [int(x) for x in sys.argv[2].split(",")]

for pno in pages:
    page = doc[pno - 1]
    words = page.get_text("words")  # x0,y0,x1,y1,word,block,line,wordno
    rows = {}
    for w in words:
        x0, y0, x1, y1, txt = w[0], w[1], w[2], w[3], w[4]
        key = round(y0 / 6)
        rows.setdefault(key, []).append((x0, txt))
    print(f"===== PAGE {pno} =====")
    for key in sorted(rows):
        items = sorted(rows[key])
        line = " | ".join(f"{x:.0f}:{t}" for x, t in items)
        print(f"{key*6:6.0f}  {line}")
