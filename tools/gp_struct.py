# -*- coding: utf-8 -*-
import json, sys
sys.stdout.reconfigure(encoding="utf-8")
H = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools"
d = json.load(open(H + r"\_gp_summary.json", encoding="utf-8"))
g = d["groups"]
print("type(groups) =", type(g))
if isinstance(g, dict):
    for k, v in g.items():
        print(f"  {k!r}: {json.dumps(v, ensure_ascii=False)[:230]}")
else:
    for x in g:
        print("  ", json.dumps(x, ensure_ascii=False)[:230])
print("\n--- TOTALS ---")
for k, v in d["totals"].items():
    print(f"  {k:<12}{float(v):>18,.2f}")
print("\n--- SMR_ROWS sample ---")
for r in d["smr_rows"][:5]:
    print("  ", json.dumps(r, ensure_ascii=False)[:300])
