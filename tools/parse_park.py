import fitz, sys
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\кабель Саратовцы\_rd\ПОС.pdf")

for pno in (59, 60, 61, 62):
    page = d[pno - 1]
    print(f"\n===== PAGE {pno} =====")
    words = page.get_text("words")
    rows = {}
    for w in words:
        x0, y0, x1, y1, t = w[0], w[1], w[2], w[3], w[4]
        # только правая часть таблицы где колонки количеств
        if x0 < 300:
            continue
        key = round(y0 / 5)
        rows.setdefault(key, []).append((x0, t))
    for k in sorted(rows):
        items = sorted(rows[k])
        print(f"y={k*5:5.0f}  " + "  ".join(f"x={x:.0f}:{t}" for x, t in items))
