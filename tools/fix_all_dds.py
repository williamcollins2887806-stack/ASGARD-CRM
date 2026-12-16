import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\xlsx_final.py"
s = open(p, encoding="utf-8").read()

# --- 1. оплата: нормализуем МАСШТАБОМ на всю цену
old = """PAY_LAG = 2
pay_by = {}
for (y,m), v in work_by.items():
    key = dm(mk(y,m) + PAY_LAG)
    pay_by[key] = pay_by.get(key, D("0")) + v*D("1.22")
diff = PRICE_VAT - sum(pay_by.values(), D("0"))
pay_by[max(pay_by)] += diff"""
new = """PAY_LAG = 2
pay_by = {}
for (y,m), v in work_by.items():
    key = dm(mk(y,m) + PAY_LAG)
    pay_by[key] = pay_by.get(key, D("0")) + v
tp0 = sum(pay_by.values(), D("0"))
kpay = PRICE_VAT / tp0          # масштаб: работы + резерв -> полная цена с НДС
pay_by = {k: v * kpay for k, v in pay_by.items()}"""
assert old in s, "1"
s = s.replace(old, new)

# --- 2. зачёт: ровно AVANS, последняя доля калибруется
old2 = """zach = {}
mw = [kk for kk in sorted(pay_by) if pay_by[kk] > 0]
tp = sum((pay_by[kk] for kk in mw), D("0"))
acc = D("0")
for i, kk in enumerate(mw):
    if i == len(mw) - 1:
        zach[kk] = -(AVANS - acc)
    else:
        v = -(AVANS * pay_by[kk] / tp)
        zach[kk] = v
        acc += -v"""
new2 = """zach = {}
mw = [kk for kk in sorted(pay_by) if pay_by[kk] > 0]
tp = sum((pay_by[kk] for kk in mw), D("0"))
acc = D("0")
for i, kk in enumerate(mw):
    if i == len(mw) - 1:
        zach[kk] = -(AVANS - acc)
    else:
        v = AVANS * pay_by[kk] / tp
        zach[kk] = -v
        acc += v
assert abs(sum((-v for v in zach.values()), D("0")) - AVANS) < D("1"), "зачёт не сходится\""""
assert old2 in s, "2"
s = s.replace(old2, new2)

# --- 3. итог остатка = конечный остаток, а не сумма
old3 = """r, tcum = line(ws2, r, "Остаток нарастающим итогом", "", cum, fill=BLU2, bold=True)"""
new3 = """r, tcum = line(ws2, r, "Остаток нарастающим итогом", "", cum, fill=BLU2, bold=True)
# в колонке ИТОГО для остатка показываем КОНЕЧНЫЙ остаток, а не сумму
_final_cum = cum[MONTHS[-1]]
_c = ws2.cell(row=r-1, column=4+len(MONTHS), value=float(_final_cum/M))
_c.number_format = "#,##0.0"; _c.font = B_F; _c.alignment = RIGHT
_c.fill = PatternFill("solid", fgColor=BLU2); tcum = _final_cum"""
assert old3 in s, "3"
s = s.replace(old3, new3)

open(p, "w", encoding="utf-8").write(s)
print("все 3 правки применены")
