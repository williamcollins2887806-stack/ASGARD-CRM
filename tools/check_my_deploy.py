"""Статус ровно тех файлов, которые я выкатывал."""
import json
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

MINE = [
    "public/assets/js/ting_icon_paths.js",
    "public/assets/icons/ting-sprite.svg",
    "public/assets/js/ting_icons.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

d = json.load(open("tests/reports/ASSET-SILENT-REVERTS.json", encoding="utf-8"))
by_path = {r["path"]: r for r in d["rows"]}

print(f"{'файл':44} {'вердикт':16} {'local':13} {'prod':13} совпало")
print("-" * 100)
all_ok = True
for f in MINE:
    r = by_path.get(f)
    if not r:
        print(f"{f:44} НЕТ В ОТЧЁТЕ")
        all_ok = False
        continue
    same = r.get("local") == r.get("prod")
    if not same:
        all_ok = False
    print(f"{f:44} {r['verdict']:16} {str(r.get('local')):13} "
          f"{str(r.get('prod')):13} {'да' if same else 'НЕТ'}")

print()
print("ИТОГ:", "все мои файлы на проде совпадают с локальными" if all_ok
      else "ЕСТЬ РАСХОЖДЕНИЯ")
sys.exit(0 if all_ok else 1)
