import sqlite3, sys
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

print("=" * 100)
print("ФССЦпг-2020: расценки на перевозку автосамосвалами (все классы и расстояния)")
print("=" * 100)
rows = c.execute("""SELECT code, name, unit, price_cost FROM rates
                    WHERE base_type='ФССЦпг-2020' AND name LIKE '%самосвал%'
                    ORDER BY code LIMIT 60""").fetchall()
for r in rows:
    print(f"{r['code']:<16} {r['unit']:<14} {r['price_cost']:>8} | {r['name'][:78]}")

print("\n\n" + "=" * 100)
print("Структура: сколько расценок и какие расстояния")
print("=" * 100)
cnt = c.execute("""SELECT COUNT(*) FROM rates WHERE base_type='ФССЦпг-2020'
                   AND name LIKE '%самосвал%'""").fetchone()[0]
print(f"всего: {cnt}")

# группируем по классу груза
import re
classes = {}
for r in rows:
    m = re.search(r"(\w+) класса", r["name"])
    if m: classes[m.group(1)] = classes.get(m.group(1), 0) + 1
print("по классам:", classes)

print("\n\n" + "=" * 100)
print("Проверка: какой код для нашего случая (грунт, песок — I класс, 40-100 км)")
print("=" * 100)
for r in rows:
    if "I класса" in r["name"] or "1 класс" in r["name"]:
        print(f"{r['code']:<16} {r['price_cost']:>8} | {r['name'][:80]}")
