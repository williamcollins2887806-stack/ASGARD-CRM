import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

Q = [
 ("рекультив", "%рекультив%"),
 ("плодородн", "%плодородн%"),
 ("грунт растит", "%грунт%растительн%"),
 ("снятие грунта", "%снятие%грунт%"),
 ("нанесение грунта", "%нанесен%грунт%"),
 ("перемещение грунта", "%перемещен%грунт%"),
 ("планировка", "%планировк%площад%"),
 ("посев трав", "%посев%трав%"),
 ("вспашка", "%вспашк%"),
]
for label, pat in Q:
    rows = c.execute("""SELECT code, base_type, name, unit, price_cost, nr_ref, sp_ref
                        FROM rates WHERE name LIKE ?
                        AND base_type IN ('ФЕР-2020','ФЕРм-2020') LIMIT 10""", (pat,)).fetchall()
    print(f"\n### {label} ({len(rows)})")
    for r in rows:
        print(f"  {r['base_type']:<10} {r['code']:<14} {r['unit']:<10} ПЗ={r['price_cost']:>9} | {r['name'][:95]}")
