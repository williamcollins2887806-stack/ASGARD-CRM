import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\indices.sqlite")
c.row_factory = sqlite3.Row

print("=== группы ресурсов (1 зона Кировская, как структура) ===")
for r in c.execute("""SELECT DISTINCT group_number, group_name FROM indices
                      WHERE price_zone_id=157 AND period_id=427 ORDER BY group_number"""):
    print(f"  {r['group_number']:>3}  {r['group_name']}")

print("\n=== кабель / оптика / песок в каталоге ФССЦ ===")
c2 = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c2.row_factory = sqlite3.Row
for pat in ("%кабель%оптическ%", "%кабель%волоконно%", "%кабел%связи%", "%песок%природн%"):
    rows = c2.execute("""SELECT DISTINCT code, base_type, name, unit FROM resources_catalog
                         WHERE name LIKE ? LIMIT 10""", (pat,)).fetchall()
    print(f"\n-- {pat} ({len(rows)})")
    for r in rows:
        print(f"   {r['base_type']:<8} {r['code']:<24} {r['unit']:<10} {r['name'][:85]}")
