import sqlite3, sys, json
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=== примеры rates с процентами НР/СП ===")
for code in ("01-01-055-02", "01-02-089-01", "10-06-048-05", "25-10-001-01", "01-01-005-02"):
    r = c.execute("""SELECT code, name, unit, base_type, price_cost, price_salary,
                     price_salary_mach, price_machines, price_materials,
                     nr_ref, sp_ref, nr_percent, sp_percent
                     FROM rates WHERE code=? AND base_type IN ('ФЕР-2020','ФЕРм-2020')""",
                  (code,)).fetchone()
    print(json.dumps(dict(r) if r else {"code": code, "found": False}, ensure_ascii=False))

print("\n=== сколько расценок имеют nr_percent ===")
print(c.execute("SELECT COUNT(*) FROM rates WHERE nr_percent IS NOT NULL AND nr_percent<>''").fetchone()[0])
print("всего ФЕР:", c.execute("SELECT COUNT(*) FROM rates WHERE base_type='ФЕР-2020'").fetchone()[0])

print("\n=== уникальные nr_ref (виды работ) ===")
for r in c.execute("SELECT nr_ref, sp_ref, COUNT(*) c FROM rates WHERE base_type='ФЕР-2020' AND nr_ref IS NOT NULL GROUP BY nr_ref, sp_ref ORDER BY c DESC LIMIT 25"):
    print(f"  {r['nr_ref']:<18} {r['sp_ref']:<18} {r['c']}")
