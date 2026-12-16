"""Показывает prod-only строки — что именно потеряется при заливке."""
import json
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

d = json.load(open("tests/reports/ASSET-SILENT-REVERTS.json", encoding="utf-8"))
for r in d["rows"]:
    po = r.get("prodOnly") or []
    if not po:
        continue
    print(f"\n=== {r['path']} ({r['verdict']}) ===")
    print(f"  md5: local={r['local']} head={r['head']} prod={r['prod']}")
    for line in po[:20]:
        print(f"  prod: {line}")
