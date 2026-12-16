import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=== ресурсы: есть ли цены ===")
cols = [r[1] for r in c.execute("PRAGMA table_info(resources_catalog)")]
print(cols)
for r in c.execute("SELECT * FROM resources_catalog LIMIT 3"):
    print(dict(r))

print("\n=== поиск материалов ФССЦ ===")
PAT = [
    ("кабель оптический", "%оптическ%кабел%"),
    ("кабель ВОК", "%волоконно%"),
    ("песок", "%песок%"),
    ("муфта оптическая", "%муфт%оптическ%"),
    ("лента сигнальная", "%лент%сигналь%"),
    ("труба ПЭ 110", "%труб%полиэтилен%110%"),
    ("бентонит", "%бентонит%"),
    ("стойка КИП", "%кип%"),
]
for label, pat in PAT:
    rows = c.execute("""
        SELECT code, base_type, name, unit, category FROM resources_catalog
        WHERE name LIKE ? ORDER BY code LIMIT 8
    """, (pat,)).fetchall()
    print(f"\n-- {label}: {len(rows)}")
    for r in rows:
        print(f"   {r['base_type']:<12} {r['code']:<22} {r['unit']:<10} {r['name'][:90]}")
