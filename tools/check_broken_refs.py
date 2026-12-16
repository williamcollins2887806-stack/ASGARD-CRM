"""Проверка: ссылается ли локальный index.html на файлы, которых нет на проде.

Если да — заливка index.html создаст новые 404 вместо того, чтобы чинить.
"""
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# Список того, чего нет на проде (из отчёта аудита)
audit = json.load(open("tests/reports/ASSET-SILENT-REVERTS.json", encoding="utf-8"))
missing_on_prod = {r["path"] for r in audit["rows"] if r["verdict"] == "PROD_MISSING"}

html = Path("public/index.html").read_text(encoding="utf-8", errors="replace")

# Все локальные ссылки на assets
refs = re.findall(r'(?:src|href)="(?:/?)(assets/[^"?]+)', html)
refs = sorted(set(refs))

print(f"локальный index.html ссылается на {len(refs)} ассетов")
print(f"из них нет на проде по отчёту: {len(missing_on_prod)}")
print()

# Проверим пересечение
broken = []
for r in refs:
    local_path = "public/" + r
    if local_path in missing_on_prod:
        broken.append(r)

if broken:
    print("=== ССЫЛКИ НА ОТСУТСТВУЮЩЕЕ НА ПРОДЕ (создадут 404) ===")
    for b in broken:
        exists_local = Path("public/" + b).exists()
        print(f"  {b}  (локально: {'есть' if exists_local else 'НЕТ'})")
else:
    print("битых ссылок не найдено")

# Отдельно: только скрипты ting
print()
print("=== подключения ting-скриптов в локальном index.html ===")
for m in re.finditer(r'src="(assets/js/ting[a-z_]*\.js)[^"]*"', html):
    p = "public/" + m.group(1)
    on_prod = "public/" + m.group(1) not in missing_on_prod
    print(f"  {m.group(1):32} локально={'да' if Path(p).exists() else 'НЕТ'}  "
          f"на проде={'да' if on_prod else 'НЕТ'}")
