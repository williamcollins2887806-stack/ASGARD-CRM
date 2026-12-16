import sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\xlsx_final.py"
s = open(p, encoding="utf-8").read()

old = """tp0 = sum(pay_by.values(), D("0"))
kpay = PRICE_VAT / tp0          # масштаб: работы + резерв -> полная цена с НДС
pay_by = {k: v * kpay for k, v in pay_by.items()}"""
new = """# работы без НДС -> с НДС, затем масштаб на полную цену (включая резерв)
pay_by = {k: v * NDS for k, v in pay_by.items()}
tp0 = sum(pay_by.values(), D("0"))
kpay = PRICE_VAT / tp0
pay_by = {k: v * kpay for k, v in pay_by.items()}
assert abs(sum(pay_by.values(), D("0")) - PRICE_VAT) < D("1"), "оплата не равна цене\""""
assert old in s, "блок масштаба"
s = s.replace(old, new)
open(p, "w", encoding="utf-8").write(s)
print("ok")
