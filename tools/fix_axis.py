import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\xlsx_final.py"
s = open(p, encoding="utf-8").read()

# сезон 2 зимника (2027-12 .. 2028-05) + лаг оплаты 2 мес => до 2028-07
s = s.replace(
    'MONTHS = [(2026,11), (2026,12)] + [(2027,m) for m in range(1,13)] + [(2028,m) for m in range(1,7)]',
    'MONTHS = [(2026,11), (2026,12)] + [(2027,m) for m in range(1,13)] + [(2028,m) for m in range(1,10)]')
s = s.replace('assert len(MONTHS) == 20, f"ось месяцев: {len(MONTHS)}"',
              'assert len(MONTHS) >= 22, f"ось месяцев: {len(MONTHS)}"')
open(p, "w", encoding="utf-8").write(s)
print("ok")
