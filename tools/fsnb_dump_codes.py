import sqlite3, sys, json
sys.stdout.reconfigure(encoding="utf-8")
c = sqlite3.connect(r"D:\tools\smeta-mcp\data\fsnb.sqlite")
c.row_factory = sqlite3.Row

CODES = [
    ("ФЕР-2020", "01-02-089-05"), ("ФЕР-2020", "01-02-089-06"),
    ("ФЕР-2020", "01-02-089-09"), ("ФЕР-2020", "01-02-089-01"),
    ("ФЕР-2020", "01-01-005-02"), ("ФЕР-2020", "01-01-005-01"),
    ("ФЕР-2020", "01-01-055-02"), ("ФЕР-2020", "01-01-055-01"),
    ("ФЕР-2020", "01-01-034-02"), ("ФЕР-2020", "01-02-001-01"),
    ("ФЕР-2020", "31-01-039-01"), ("ФЕР-2020", "31-01-039-02"),
    ("ФЕРм-2020", "10-06-048-05"), ("ФЕРм-2020", "10-06-048-01"),
    ("ФЕРм-2020", "10-06-061-05"), ("ФЕРм-2020", "10-06-061-01"),
    ("ФЕРм-2020", "10-06-015-08"),
    ("ФЕР-2020", "25-10-001-01"), ("ФЕР-2020", "25-10-001-16"),
    ("ФЕР-2020", "01-02-087-01"), ("ФЕР-2020", "01-02-087-03"),
    ("ФЕР-2020", "33-03-004-01"), ("ФЕР-2020", "33-03-003-01"),
    ("ФЕР-2020", "01-02-074-01"), ("ФЕР-2020", "01-02-074-05"),
    ("ФЕР-2020", "27-09-004-02"),
    ("ФЕР-2020", "01-01-032-01"), ("ФЕР-2020", "01-01-033-01"),
    ("ФЕР-2020", "01-02-027-01"), ("ФЕР-2020", "01-01-031-02"),
]
for bt, code in CODES:
    r = c.execute("""SELECT code,name,unit,price_cost,price_salary,price_salary_mach,
                     price_machines,price_materials,nr_ref,sp_ref
                     FROM rates WHERE code=? AND base_type=?""", (code, bt)).fetchone()
    if not r:
        print(f"MISS {bt} {code}")
        continue
    tot = r["price_cost"]; s = (r["price_salary"] or 0)+(r["price_machines"] or 0)+(r["price_materials"] or 0)
    ok = "OK" if abs(tot-s) < 0.02 else "!!"
    print(f"{ok} {bt:<10} {code:<14} {r['unit']:<12} ПЗ={tot:>11} ОЗП={r['price_salary'] or 0:>9} "
          f"ЭМ={r['price_machines'] or 0:>10} ЗПМ={r['price_salary_mach'] or 0:>8} М={r['price_materials'] or 0:>9} "
          f"| {r['nr_ref']}/{r['sp_ref']}")
    print(f"     {r['name']}")
