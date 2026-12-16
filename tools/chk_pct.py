import json, sys
from decimal import Decimal as D
sys.stdout.reconfigure(encoding="utf-8")
F = json.load(open(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_final_bal.json", encoding="utf-8"))
B = json.load(open(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_balance.json", encoding="utf-8"))
n = lambda v: D(str(v))
mo = n(F["mar_own"]); ms = n(F["mar_sub"]); pn = n(F["profit_normal"])
pf = n(F["profit"]); rev = n(B["rev_no"])
for lbl, v in [("mar_own", mo), ("mar_sub", ms), ("profit", pf),
               ("normal", pn), ("fix+loss", pn - ms)]:
    print("%-10s %16s   %5.1f %%" % (lbl, f"{v:,.0f}", v / rev * 100))
