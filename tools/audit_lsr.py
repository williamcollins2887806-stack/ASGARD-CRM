# -*- coding: utf-8 -*-
"""
АУДИТ ЛСР: ищем двойной счёт и пропущенные материалы.
Для каждой расценки смотрим, что УЖЕ включено в неё, и сравниваем
с тем, что я вынес отдельными строками.
"""
import sqlite3, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

CODES = [
    ("ФЕР-2020", "01-02-027-01", "Планировка площадей"),
    ("ФЕР-2020", "01-02-040-02", "Посев трав"),
    ("ФЕР-2020", "01-02-089-06", "Рыхление клин-молотом"),
    ("ФЕР-2020", "01-01-005-02", "Разработка траншеи роторным"),
    ("ФЕР-2020", "31-01-039-02", "Песчаное основание"),
    ("ФЕР-2020", "01-01-034-02", "Засыпка бульдозером"),
    ("ФЕР-2020", "01-02-001-01", "Уплотнение катком"),
    ("ФЕРм-2020", "10-06-048-05", "Прокладка ВОК в траншее"),
    ("ФЕРм-2020", "10-06-015-08", "Столбик замерный КИП"),
    ("ФЕР-2020", "33-03-004-01", "Забивка заземлителя"),
    ("ФЕРм-2020", "10-06-061-05", "Монтаж муфты в колодце"),
    ("ФЕРм-2020", "10-06-015-10", "Ввод кабеля в НУП"),
    ("ФЕРм-2020", "08-02-147-01", "Кабель по конструкциям"),
    ("ФЕР-2020", "25-10-001-01", "ГНБ базовый 30 м"),
    ("ФЕР-2020", "25-10-001-16", "ГНБ добавка /м"),
    ("ФЕР-2020", "01-02-087-03", "Надвижка снега бульдозером"),
]

print("=" * 100)
print("ЧТО УЖЕ ВХОДИТ В КАЖДУЮ РАСЦЕНКУ (материалы)")
print("=" * 100)
for bt, code, label in CODES:
    r = c.execute("""SELECT name,unit,price_materials FROM rates WHERE code=? AND base_type=?""",
                  (code, bt)).fetchone()
    mats = c.execute("""SELECT resource_code, resource_name, unit, qty_per_unit FROM resources
                        WHERE work_code=? AND work_base_type=? AND resource_type='materials'
                        ORDER BY resource_code""", (code, bt)).fetchall()
    print(f"\n### {label}  [{bt} {code}]")
    print(f"    ед.: {r['unit']}, материалов в базе: {r['price_materials']} руб. (в ценах 2000)")
    if not mats:
        print("    МАТЕРИАЛОВ НЕТ — всё выносить отдельно")
    for m in mats:
        print(f"    · {m['resource_code']:<20} {m['qty_per_unit']:>10} {m['unit']:<8} {m['resource_name'][:62]}")
