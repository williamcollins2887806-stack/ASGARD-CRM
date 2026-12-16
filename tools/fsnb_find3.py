import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

Q = [
 ("ввод кабеля", "%ввод%кабел%"),
 ("эстакада прокладка", "%по%эстакад%"),
 ("знак предупред", "%знак%предупред%"),
 ("камера оптическая", "%камер%"),
 ("колодец полимерный", "%колодец%полимер%"),
 ("муфта ввода", "%муфт%ввод%"),
 ("измерения ВОЛС", "%измерен%"),
 ("рефлектометр", "%рефлектом%"),
 ("труба стальная прокладка", "%труб%стальн%прокладк%"),
 ("футляр", "%футляр%"),
 ("крепление кабеля", "%креплен%кабел%"),
 ("кабель по конструкциям", "%по%конструкц%кабел%"),
]
for label, pat in Q:
    rows = c.execute("""SELECT code, base_type, name, unit, price_cost FROM rates
                        WHERE name LIKE ? AND base_type IN ('ФЕР-2020','ФЕРм-2020')
                        ORDER BY base_type, code LIMIT 8""", (pat,)).fetchall()
    print(f"\n### {label} ({len(rows)})")
    for r in rows:
        print(f"  {r['base_type']:<10} {r['code']:<14} {r['unit']:<12} ПЗ={r['price_cost']:>10} | {r['name'][:92]}")
