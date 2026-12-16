# -*- coding: utf-8 -*-
"""Отладка: почему поступления не сходятся с ценой."""
import sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
Q2 = lambda x: D(x).quantize(D("0.01"))
M = D("1000000"); NDS = D("1.22")
PRICE_VAT = D("1630000000"); AVANS = Q2(PRICE_VAT * D("0.30"))

# имитируем оплату: сумма должна быть 1 630
pay = {"a": D("300"), "b": D("400"), "c": D("500"), "d": D("430")}
tp = sum(pay.values(), D("0"))
print("оплата всего:", tp)

zach = {}
for k, v in pay.items():
    zach[k] = -(AVANS * v / tp)
print("зачёт всего:", sum(zach.values(), D("0")), "(должно быть", -AVANS, ")")

net = {}
for k in pay:
    net[k] = pay[k] + zach[k]
print("чистые (без аванса):", sum(net.values(), D("0")))
print("должно быть:", PRICE_VAT - AVANS)
print("с авансом:", sum(net.values(), D("0")) + AVANS)

print("\nПРОВЕРКА:")
print("  цена - аванс =", PRICE_VAT - AVANS)
print("  оплата + зачёт =", tp + sum(zach.values(), D("0")))
