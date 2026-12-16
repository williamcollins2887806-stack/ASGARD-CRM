import sqlite3, sys, json
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\indices.sqlite")
print("TABLES:")
for (n,) in c.execute("SELECT name FROM sqlite_master WHERE type='table'"):
    cols = [r[1] for r in c.execute(f"PRAGMA table_info('{n}')")]
    cnt = c.execute(f"SELECT COUNT(*) FROM '{n}'").fetchone()[0]
    print(f"  {n} ({cnt}): {cols}")

print("\n=== ценовые зоны ===")
for n in ("price_zones", "zones", "periods"):
    try:
        for r in c.execute(f"SELECT * FROM {n} LIMIT 10"):
            print(" ", n, r)
    except Exception as e:
        pass

print("\n=== есть ли ЯНАО / Салехард / Новый Уренгой ===")
for pat in ("%Ямал%", "%Салехард%", "%Уренгой%", "%Надым%", "%Воркута%"):
    try:
        rows = c.execute("SELECT DISTINCT price_zone_name FROM indices WHERE price_zone_name LIKE ?", (pat,)).fetchall()
        print(pat, rows[:5])
    except Exception as e:
        print(pat, "err", e)
