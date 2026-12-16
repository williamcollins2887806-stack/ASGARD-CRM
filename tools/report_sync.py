"""Разбор плана синхронизации ассетов."""
import json
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

d = json.load(open("tests/reports/ASSET-SYNC-REPORT.json", encoding="utf-8"))
print("ключи:", list(d.keys()))

for k in d:
    v = d[k]
    if isinstance(v, (int, str, bool)):
        print(f"  {k}: {v}")
    elif isinstance(v, list):
        print(f"  {k}: список из {len(v)}")
    elif isinstance(v, dict):
        print(f"  {k}: словарь, ключей {len(v)}")
