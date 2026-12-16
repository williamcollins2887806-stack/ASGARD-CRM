"""Какие файлы не дошли до прода по пост-деплой аудиту."""
import json
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

d = json.load(open("tests/reports/ASSET-SILENT-REVERTS.json", encoding="utf-8"))
print("режим:", d["mode"])
print("итоги:", json.dumps(d["totals"], ensure_ascii=False))

print("\n=== файлы, где local != prod ===")
for r in d["rows"]:
    local, prod = r.get("local"), r.get("prod")
    if local and prod and local != prod:
        print(f"  {r['path']}")
        print(f"      local={local}  head={r.get('head')}  prod={prod}  verdict={r.get('verdict')}")

print("\n=== которых нет на проде (PROD_MISSING) ===")
for r in d["rows"]:
    if r.get("verdict") == "PROD_MISSING":
        print(f"  {r['path']}  local={r.get('local')}")
