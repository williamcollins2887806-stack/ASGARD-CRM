import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row
for code in ("23-01-001-01", "23-01-001-02"):
    r = c.execute("SELECT name,unit,price_cost,price_salary,price_machines,price_materials,nr_ref FROM rates WHERE code=? AND base_type='ФЕР-2020'", (code,)).fetchone()
    print(f"\n=== {code} ===")
    print(f"  {r['name']}")
    print(f"  ед: {r['unit']} | ПЗ: {r['price_cost']} | ОЗП: {r['price_salary']} | ЭМ: {r['price_machines']} | М: {r['price_materials']}")
    print(f"  НР/СП: {r['nr_ref']}")
    for x in c.execute("SELECT resource_type,resource_name,unit,qty_per_unit FROM resources WHERE work_code=? AND work_base_type='ФЕР-2020'", (code,)):
        print(f"    {x['resource_type']:<18} {x['qty_per_unit']:>10} {x['unit']:<8} {x['resource_name'][:62]}")

print("\n\n=== СРАВНЕНИЕ: другие варианты устройства постели ===")
for pat in ("%основани%под%трубопровод%", "%песчан%основан%", "%подсыпк%транше%"):
    rows = c.execute("""SELECT code,base_type,name,unit,price_cost,price_salary,price_materials,nr_ref
                        FROM rates WHERE name LIKE ? AND base_type='ФЕР-2020' LIMIT 5""", (pat,)).fetchall()
    print(f"\n-- {pat}")
    for x in rows:
        print(f"   {x['code']:<14} {x['unit']:<10} ПЗ={x['price_cost']:>9} ОЗП={x['price_salary']:>8} М={x['price_materials']:>7} | {x['name'][:58]}")
