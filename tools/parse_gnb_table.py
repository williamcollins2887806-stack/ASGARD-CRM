import fitz, sys, re
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
d = fitz.open(r"C:\Users\Nikita-ASGARD\Desktop\кабель Саратовцы\_rd\ПОС.pdf")

# Таблица 8.5 на стр. 97-99. Столбцы:
# группа грунта | вид грунта | протяженность, м | раствор м3 | сода кг | ксантан кг | РНРА кг | шлам м3 | бентонит т
txt = ""
for p in (97, 98, 99):
    txt += d[p - 1].get_text()

# Разбиваем на этапы
i812 = txt.find("Этап 8.1.2")
part1 = txt[:i812] if i812 > 0 else txt
print("--- часть 8.1.1 длина", len(part1))

# Ищем строки-данные: строка начинается с группы (1-4), затем вид грунта, затем числа
rows = []
for line in part1.split("\n"):
    s = line.strip()
    m = re.match(r"^([1-4])$", s)
    if m:
        rows.append([s])
    elif rows and len(rows[-1]) < 8:
        rows[-1].append(s)

print("\nСтроки таблицы (сырые):")
for r in rows:
    print("  ", r)
