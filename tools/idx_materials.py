import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\indices.sqlite")
c.row_factory = sqlite3.Row

print("=== одна и та же позиция в разных зонах: base_price одинаков? ===")
rows = c.execute("""SELECT price_zone_id, price_zone_name, period_name, resource_code,
                    resource_name, unit, base_price, index_value
                    FROM indices
                    WHERE resource_code='02.3.01.02-0041'
                    ORDER BY price_zone_id, period_id""").fetchall()
for r in rows:
    print(f"  zone={r['price_zone_id']:<4} {r['period_name']:<18} base={r['base_price']:<10} idx={r['index_value']}")

print("\n=== поиск нужных материалов ===")
Q = [
    ("песок строительный", "%песок%строительн%"),
    ("песчаная смесь", "%смесь%песчан%"),
    ("кабель оптический", "%кабель%волоконно%"),
    ("муфта оптическая", "%муфт%оптическ%"),
    ("труба ПЭ", "%труб%полиэтилен%"),
    ("бентонит", "%бентонит%"),
    ("лента", "%лент%сигнальн%"),
    ("столбик", "%столбик%"),
    ("заземлитель", "%заземлител%"),
    ("гильза КДЗС", "%гильза%"),
]
for label, pat in Q:
    rows = c.execute("""SELECT DISTINCT resource_code, resource_name, unit, base_price
                        FROM indices WHERE resource_name LIKE ?
                        AND price_zone_id=157 AND period_id=427 LIMIT 6""", (pat,)).fetchall()
    print(f"\n-- {label} ({len(rows)})")
    for r in rows:
        print(f"   {r['resource_code']:<22} {r['unit']:<10} base={r['base_price']:<12} {r['resource_name'][:80]}")
