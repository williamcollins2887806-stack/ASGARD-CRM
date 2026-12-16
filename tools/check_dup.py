import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=== ДУБЛИ в ресурсах 23-01-001-01? ===")
rows = c.execute("""SELECT resource_type, resource_code, resource_name, unit, qty_per_unit
                    FROM resources WHERE work_code='23-01-001-01' AND work_base_type='ФЕР-2020'""").fetchall()
print(f"всего записей: {len(rows)}")
for r in rows:
    print(f"  {r['resource_type']:<18} code={r['resource_code']!r:<12} {r['qty_per_unit']:>8} {r['unit']:<8} {r['resource_name'][:58]}")

print("\n=== Проверка: сколько расценок имеют ДВЕ записи labor с одним значением ===")
dup = c.execute("""SELECT work_code, work_base_type, COUNT(*) cnt
                   FROM resources WHERE resource_type='labor'
                   AND resource_name LIKE '%Затраты труда рабочих-строителей%'
                   GROUP BY work_code, work_base_type HAVING cnt > 1 LIMIT 5""").fetchall()
print(f"  дублей 'Затраты труда рабочих-строителей': {len(dup)}")

print("\n=== Итог: как считать трудоёмкость правильно ===")
print("  В базе на каждую расценку ДВА вида записи labor:")
print("   1) с кодом разряда: '1-100-37 Затраты труда рабочих (Средний разряд - 3,7)'")
print("   2) без кода:        '1 Затраты труда рабочих-строителей'")
print("  Оба содержат ОДНО И ТО ЖЕ количество. Считать надо ОДИН раз.")
print()
n1 = c.execute("""SELECT COUNT(*) FROM resources WHERE work_code='23-01-001-01'
                  AND work_base_type='ФЕР-2020' AND resource_type='labor'
                  AND resource_name NOT LIKE '1 Затраты%'""").fetchone()[0]
n2 = c.execute("""SELECT COUNT(*) FROM resources WHERE work_code='23-01-001-01'
                  AND work_base_type='ФЕР-2020' AND resource_type='labor'
                  AND resource_name LIKE '1 Затраты%'""").fetchone()[0]
print(f"  для 23-01-001-01: с кодом разряда {n1}, без кода {n2}")
