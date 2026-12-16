import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\xlsx_final.py"
s = open(p, encoding="utf-8").read()

# 1) зачёт: считаем от полной оплаты, корректируем точно
old1 = """# зачёт аванса ровно на сумму аванса, пропорционально оплате
zach = {}
mw = [kk for kk in sorted(pay_by) if pay_by[kk] > 0]
tp = sum((pay_by[kk] for kk in mw), D("0"))
for kk in mw:
    zach[kk] = -(AVANS * pay_by[kk] / tp)
# калибровка до копейки
corr = AVANS - sum((-v for v in zach.values()), D("0"))
zach[mw[-1]] -= corr"""
new1 = """# зачёт аванса ровно на сумму аванса, пропорционально оплате
zach = {}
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
assert old1 in s, "блок 1"
s = s.replace(old1, new1)

# 2) остаток нарастающим: пересчитываем ПОСЛЕ всех строк, отдельным проходом
old2 = """cum = {}; run = D("0")
for (y, m) in MONTHS:
    run += flow.get((y, m), D("0")); cum[(y, m)] = run
r, tcum = line(ws2, r, "Остаток нарастающим итогом", "", cum, fill=BLU2, bold=True)"""
new2 = """cum = {}; run = D("0")
for (y, m) in MONTHS:
    run += flow.get((y, m), D("0"))
    cum[(y, m)] = run
r, tcum = line(ws2, r, "Остаток нарастающим итогом", "", cum, fill=BLU2, bold=True)"""
assert old2 in s, "блок 2"
s = s.replace(old2, new2)

open(p, "w", encoding="utf-8").write(s)
print("ok")
