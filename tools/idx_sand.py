import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\indices.sqlite")
c.row_factory = sqlite3.Row

print("=== песок 02.3.01.02-0041 во всех зонах/периодах ===")
for r in c.execute("""SELECT price_zone_id, period_name, base_price, index_value, resource_name
                      FROM indices WHERE resource_code='02.3.01.02-0041'
                      ORDER BY price_zone_id, period_id"""):
    print(f"  z={r['price_zone_id']:<4} {r['period_name']:<18} base={r['base_price']:<10} idx={r['index_value']:<7} {r['resource_name'][:60]}")

print("\n=== сколько индексов по песку вообще ===")
n = c.execute("SELECT COUNT(*) FROM indices WHERE resource_name LIKE '%песок%'").fetchone()[0]
print(" ", n)

print("\n=== группы материалов по песку (что индексируется) ===")
for r in c.execute("""SELECT DISTINCT group_number, group_name FROM indices
                      WHERE group_name LIKE '%Песок%' ORDER BY group_number"""):
    print(f"  {r['group_number']:>4}  {r['group_name']}")

print("\n=== индекс группы 'Песок мелкий' в 1 зоне? используем Кировскую как структуру ===")
for r in c.execute("""SELECT price_zone_id, period_name, group_number, group_name, index_value
                      FROM indices WHERE group_number=9 AND price_zone_id=157 AND period_id=427
                      GROUP BY group_number LIMIT 5"""):
    print(f"  z={r['price_zone_id']} {r['period_name']} grp={r['group_number']} idx={r['index_value']} {r['group_name']}")

print("\n=== бентонит 01.4.03.01-0009 ===")
for r in c.execute("""SELECT price_zone_id, period_name, base_price, index_value
                      FROM indices WHERE resource_code='01.4.03.01-0009'
                      ORDER BY price_zone_id, period_id"""):
    print(f"  z={r['price_zone_id']:<4} {r['period_name']:<18} base={r['base_price']:<10} idx={r['index_value']}")
