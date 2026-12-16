"""Детали красных пунктов плана синхронизации."""
import json
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

d = json.load(open("tests/reports/ASSET-SYNC-REPORT.json", encoding="utf-8"))

print("=== totals ===")
for k, v in d["totals"].items():
    print(f"  {k}: {v}")

print("\n=== differ_prod_newer (прод новее локала) ===")
for x in d["differ_prod_newer"]:
    print(" ", json.dumps(x, ensure_ascii=False)[:300])

print("\n=== index_reference_problems ===")
for x in d["index_reference_problems"]:
    print(" ", json.dumps(x, ensure_ascii=False)[:300])

print("\n=== to_upload (что зальётся) ===")
for x in d["to_upload"]:
    n = x.get("path") if isinstance(x, dict) else x
    print(" ", n)
