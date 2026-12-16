"""Разбор отчёта аудита: что расходится с продом и насколько."""
import json
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

d = json.load(open("tests/reports/ASSET-SILENT-REVERTS.json", encoding="utf-8"))
print("режим:", d["mode"])
print("прод доступен:", d["prodFetchOk"])
print("итоги:", json.dumps(d["totals"], ensure_ascii=False, indent=2))

rows = d["rows"]
print(f"\nвсего строк отчёта: {len(rows)}")

# Поля состояния могут называться иначе — посмотрим первый ряд
print("\nпример ряда:", json.dumps(rows[0], ensure_ascii=False)[:400])

print("\n=== по вердиктам, кроме OK ===")
by_verdict = {}
for r in rows:
    by_verdict.setdefault(r.get("verdict"), []).append(r)
for st, items in sorted(by_verdict.items()):
    if st == "OK":
        print(f"\nOK: {len(items)} файлов (совпадают с продом)")
        continue
    print(f"\n{st}: {len(items)}")
    for r in items:
        po = len(r.get("prodOnly") or [])
        fl = len(r.get("foreignLines") or [])
        extra = ""
        if po:
            extra += f"  prod-only строк={po}"
        if fl:
            extra += f"  чужих строк={fl}"
        print(f"  {r.get('path')}{extra}")
