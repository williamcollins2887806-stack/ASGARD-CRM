import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
print("TABLES:")
for (n,) in c.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
    print(" ", n)
print()
for (n,) in c.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
    cols = [r[1] for r in c.execute(f"PRAGMA table_info('{n}')")]
    cnt = c.execute(f"SELECT COUNT(*) FROM '{n}'").fetchone()[0]
    print(f"{n} ({cnt}): {cols}")
