import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\xlsx_final.py"
s = open(p, encoding="utf-8").read()

old = """zach = {}
mw = [kk for kk in sorted(pay_by) if pay_by[kk] > 0]
per = Q2(AVANS/D(len(mw)))
for kk in mw: zach[kk] = -per
zach[mw[-1]] -= AVANS - sum((-v for v in zach.values()), D("0"))"""

new = """# зачёт аванса ровно на сумму аванса, пропорционально оплате
zach = {}
mw = [kk for kk in sorted(pay_by) if pay_by[kk] > 0]
tp = sum((pay_by[kk] for kk in mw), D("0"))
for kk in mw:
    zach[kk] = -(AVANS * pay_by[kk] / tp)
# калибровка до копейки
corr = AVANS - sum((-v for v in zach.values()), D("0"))
zach[mw[-1]] -= corr"""

assert old in s, "блок зачёта не найден"
s = s.replace(old, new)
open(p, "w", encoding="utf-8").write(s)
print("ok")
