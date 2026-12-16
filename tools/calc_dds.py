# -*- coding: utf-8 -*-
"""Пересчёт ДДС с корректным НДС и зачётом аванса."""
import sys
from decimal import Decimal as D, ROUND_HALF_UP
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"), rounding=ROUND_HALF_UP)
M = D("1000000")
NDS = D("1.22"); NDS_RATE = D("0.22")

PRICE_VAT = D("1630000000"); PRICE_NO = Q2(PRICE_VAT / NDS)
IGOR = "Игорь"; GNB = "Субподряд ГНБ"; ZIM = "Субподряд зимник"

W = [
    ("1.1", (2026,11), (2026,12), IGOR, D("38000000")),
    ("1.2", (2026,12), (2027,1), IGOR, D("32000000")),
    ("2.1", (2026,12), (2027,1), ZIM, D("152560640")),
    ("2.2", (2026,12), (2027,1), ZIM, D("13500000")),
    ("2.3", (2026,12), (2027,1), ZIM, D("8000000")),
    ("2.4", (2027,1), (2027,4), ZIM, D("45000000")),
    ("2.5", (2027,1), (2027,5), ZIM, D("112453705")),
    ("2.6", (2027,1), (2027,3), ZIM, D("62000000")),
    ("2.7", (2027,6), (2027,9), ZIM, D("24000000")),
    ("2.8", (2027,12), (2028,5), ZIM, D("112453705")),
    ("3.1", (2027,2), (2027,5), GNB, D("275409836")),
    ("3.2", (2027,3), (2027,5), GNB, D("68852459")),
    ("4.1", (2027,2), (2027,3), IGOR, D("66300000")),
    ("4.2", (2027,2), (2027,3), IGOR, D("66300000")),
    ("4.3", (2027,2), (2027,4), IGOR, D("106000000")),
    ("4.4", (2027,3), (2027,4), IGOR, D("14700000")),
    ("5.1", (2027,4), (2027,6), IGOR, D("36300000")),
    ("5.2", (2027,4), (2027,6), IGOR, D("30300000")),
    ("6.1", (2027,6), (2027,7), IGOR, D("23000000")),
    ("6.2", (2027,9), (2027,11), IGOR, D("30000000")),
]
TOT = sum(x[4] for x in W)
MONTHS = [(2026,11), (2026,12)] + [(2027,m) for m in range(1,13)] + [(2028,m) for m in range(1,7)]
def mk(y,m): return y*12+m
def div_mm(mm): y,mo = divmod(mm-1,12); return (y, mo+1)
def span(a,b): return mk(*b) - mk(*a) + 1

SUB_VAT = D("890000000")
SUB_NO = Q2(SUB_VAT / NDS)
AVANS = Q2(PRICE_VAT * D("0.30"))

print("=" * 100)
print("ПРОВЕРКА ИСХОДНЫХ")
print("=" * 100)
print(f"Цена с НДС:     {PRICE_VAT:>16,.0f}")
print(f"Цена без НДС:   {PRICE_NO:>16,.0f}")
print(f"Субподряд с НДС:{SUB_VAT:>16,.0f}")
print(f"Субподряд без:  {SUB_NO:>16,.0f}")
print(f"Аванс:          {AVANS:>16,.0f}  ({AVANS/PRICE_VAT*100:.0f} %)")

# ---- работы по месяцам
work_by = {}
for code, a, b, who, amt in W:
    n = span(a, b)
    for k in range(n):
        key = div_mm(mk(*a) + k)
        work_by[key] = work_by.get(key, D("0")) + amt / D(n)

# ---- оплата по актам
PAY_LAG = 2
pay_by = {}
for (y, m), v in work_by.items():
    key = div_mm(mk(y, m) + PAY_LAG)
    pay_by[key] = pay_by.get(key, D("0")) + v * D("1.22")
diff = PRICE_VAT - sum(pay_by.values(), D("0"))
if abs(diff) > 1000:
    lk = max(pay_by)
    pay_by[lk] = pay_by.get(lk, D("0")) + diff

# ---- зачёт аванса: ровно AVANS, равными долями по месяцам с оплатой
zach = {}
mw = [k for k in sorted(pay_by) if pay_by[k] > 0 and k[0] in (2027, 2028)]
if mw:
    per = Q2(AVANS / D(len(mw)))
    for k in mw:
        zach[k] = -per
    corr = AVANS - sum((-v for v in zach.values()), D("0"))
    zach[mw[-1]] = zach[mw[-1]] - corr

net = {}
for k in set(list(pay_by) + list(zach) + [(2026,12)]):
    v = pay_by.get(k, D("0")) + zach.get(k, D("0"))
    if k == (2026,12): v += AVANS
    net[k] = v
TN = sum(net.values(), D("0"))
print(f"\nЧистые поступления: {TN:>16,.0f}  (должно быть {PRICE_VAT:,.0f})")

# ---- расходы
# субподряд с НДС
sub_by = {}
for code, a, b, who, amt in W:
    if who == IGOR: continue
    n = span(a, b)
    for k in range(n):
        key = div_mm(mk(*a) + k + 1)      # +1 мес после акта
        sub_by[key] = sub_by.get(key, D("0")) + amt * D("1.22") / D(n)
TS = sum(sub_by.values(), D("0"))
# масштаб на 890 (фактическая цена субчиков)
if TS:
    k = SUB_VAT / TS
    sub_by = {kk: v * k for kk, v in sub_by.items()}
    TS = SUB_VAT
print(f"Субподряд оплачено: {TS:>16,.0f}")

FOT_M = D("14000000")
fot = {k: FOT_M for k in MONTHS if (2026,12) <= k <= (2027,11)}
TFOT = sum(fot.values(), D("0"))

mat = {(2027,2): D("45000000"), (2027,3): D("45000000")}
TMAT = sum(mat.values(), D("0"))

tech = {k: D("9000000") for k in MONTHS if (2026,12) <= k <= (2027,11)}
TTECH = sum(tech.values(), D("0"))

other = {k: D("6500000") for k in MONTHS if (2026,12) <= k <= (2027,11)}
TOTH = sum(other.values(), D("0"))

# НДС к уплате: НДС с выручки − НДС с субподряда − НДС с материалов
nds_out = Q2(PRICE_VAT / NDS * NDS_RATE)
nds_in_sub = Q2(SUB_VAT / NDS * NDS_RATE)
nds_in_mat = Q2(TMAT / NDS * NDS_RATE)
nds_pay = nds_out - nds_in_sub - nds_in_mat
taxes = {}
for k in pay_by:
    if k[0] in (2027, 2028) and pay_by[k] > 0:
        share = pay_by[k] / PRICE_VAT
        taxes[k] = nds_pay * share
TTAX = sum(taxes.values(), D("0"))

print(f"\nНДС с выручки:      {nds_out/m  if False else nds_out/M:>12,.1f}")
print(f"НДС с субподряда:   {nds_in_sub/M:>12,.1f}")
print(f"НДС с материалов:   {nds_in_mat/M:>12,.1f}")
print(f"НДС к уплате:       {nds_pay/M:>12,.1f}")

all_exp = {}
for d in (sub_by, fot, mat, tech, other, taxes):
    for kk, v in d.items():
        all_exp[kk] = all_exp.get(kk, D("0")) + v
TE = sum(all_exp.values(), D("0"))

print("\n" + "=" * 100)
print("СВОДКА ДДС")
print("=" * 100)
print(f"  Поступления:      {TN/M:>12,.1f}")
print(f"  Субподряд:        {-TS/M:>12,.1f}")
print(f"  Зарплата:         {-TFOT/M:>12,.1f}")
print(f"  Материалы:        {-TMAT/M:>12,.1f}")
print(f"  Техника, ГСМ:     {-TTECH/M:>12,.1f}")
print(f"  Прочие:           {-TOTH/M:>12,.1f}")
print(f"  НДС к уплате:     {-TTAX/M:>12,.1f}")
print(f"  ИТОГО РАСХОД:     {-TE/M:>12,.1f}")
print(f"  ОСТАТОК:          {(TN-TE)/M:>+12,.1f}")

# проверка без НДС
print(f"\n  Проверка в ценах без НДС:")
print(f"    Выручка:        {PRICE_NO/M:>12,.1f}")
print(f"    Субподряд:      {-SUB_NO/M:>12,.1f}")
print(f"    Свои затраты:   {-(TFOT+TMAT+TTECH+TOTH)/M:>12,.1f}")
print(f"    Прибыль:        {(PRICE_NO-SUB_NO-TFOT-TMAT-TTECH-TOTH)/M:>+12,.1f}")
