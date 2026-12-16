# -*- coding: utf-8 -*-
import json, sys
sys.stdout.reconfigure(encoding="utf-8")
d = json.load(open(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\_lsr2.json", encoding="utf-8"))
print("=== СЕКЦИИ ===")
sec = {}
for x in d["work"]:
    sec.setdefault(x["section"], []).append(x)
for s in sorted(sec):
    items = sec[s]
    print(f"--- секция {s}: {len(items)} поз")
    for i in items:
        print("   %-14s %-64s %10s %s" % (i["code"], i["name"][:64], i["qty"], i["unit"]))
print("\n=== ЦЕНОВЫЕ ПОЗИЦИИ (материалы) ===")
for x in d["price_items"]:
    print("  %-72s %10s %-6s %s" % (x["name"][:72], x["qty"], x["unit"], x["price"]))
print("\n=== ПРОЧИЕ ===")
for x in d["other"]:
    print("  ", json.dumps(x, ensure_ascii=False)[:200])
print("\n=== СУММЫ ===")
for k, v in d["sums"].items():
    print("  %-24s %s" % (k, v))
