import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\xlsx_gap.py"
s = open(p, encoding="utf-8").read()

# раздел 2: нужны 3 числовые колонки (сумма, лизинг100, лизинг70)
old = '''row("Статья", "Сумма", "В лизинг 100 %", "В лизинг 70 %", "Примечание", bold=True, fill="D9E2F3")'''
new = '''row("Статья", "Лизинг 100 %", "", "Лизинг 70 %", "Примечание", bold=True, fill="D9E2F3")'''
assert old in s
s = s.replace(old, new)

old2 = '''t1 = D("0"); t2 = D("0")
for nm, a, b, why in items:
    t1 += a; t2 += b
    row(nm, float(a/M), float((b-a)/M) if False else float(b/M), "", why)'''
new2 = '''t1 = D("0"); t2 = D("0")
for nm, a, b, why in items:
    t1 += a; t2 += b
    row(nm, float(a/M), "", float(b/M), why)'''
assert old2 in s
s = s.replace(old2, new2)

old3 = '''row("ИТОГО НУЖНО", float(t1/M), float(t2/M), "", "", bold=True, fill="F8CBAD")'''
new3 = '''row("ИТОГО НУЖНО", float(t1/M), "", float(t2/M), "лизинг 100 % / лизинг 70 %", bold=True, fill="F8CBAD")'''
assert old3 in s
s = s.replace(old3, new3)

open(p, "w", encoding="utf-8").write(s)
print("ok")
