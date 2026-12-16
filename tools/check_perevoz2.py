import sqlite3, sys, re
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=" * 100)
print("Все серии ФССЦпг на перевозку автосамосвалами")
print("=" * 100)
rows = c.execute("""SELECT DISTINCT substr(code,1,8) prefix, COUNT(*) cnt
                    FROM rates WHERE base_type='ФССЦпг-2020' AND name LIKE '%самосвал%'
                    GROUP BY prefix ORDER BY prefix""").fetchall()
for r in rows:
    print(f"  {r['prefix']}  — {r['cnt']} расценок")

print("\n" + "=" * 100)
print("Расценки для расстояний > 60 км")
print("=" * 100)
rows = c.execute("""SELECT code,name,unit,price_cost FROM rates
                    WHERE base_type='ФССЦпг-2020' AND name LIKE '%самосвал%'
                    AND (name LIKE '%70 км%' OR name LIKE '%80 км%' OR name LIKE '%90 км%'
                         OR name LIKE '%100 км%' OR name LIKE '%каждые%')
                    ORDER BY code LIMIT 20""").fetchall()
for r in rows:
    print(f"  {r['code']:<16} {r['price_cost']:>8} | {r['name'][:88]}")

print("\n" + "=" * 100)
print("Полное название расценки 03-21-01-040 (40 км) и 03-21-01-060 (60 км)")
print("=" * 100)
for code in ("03-21-01-040", "03-21-01-060"):
    r = c.execute("SELECT * FROM rates WHERE code=? AND base_type='ФССЦпг-2020'", (code,)).fetchone()
    if r:
        print(f"\n{code}: {r['name']}")
        print(f"  ед: {r['unit']} | ПЗ: {r['price_cost']} | ОЗП: {r['price_salary']} | "
              f"ЭМ: {r['price_machines']} | ЗПМ: {r['price_salary_mach']}")
        print(f"  НР%: {r['nr_percent']} | СП%: {r['sp_percent']}")

print("\n" + "=" * 100)
print("Есть ли расценка на каждые следующие 10 км (добавка)?")
print("=" * 100)
rows = c.execute("""SELECT code,name,price_cost FROM rates
                    WHERE base_type='ФССЦпг-2020' AND name LIKE '%добавл%'
                    AND name LIKE '%самосвал%' LIMIT 10""").fetchall()
for r in rows:
    print(f"  {r['code']:<16} {r['price_cost']:>8} | {r['name'][:88]}")
if not rows:
    print("  нет — расценки идут по 1 км до 60 км")
