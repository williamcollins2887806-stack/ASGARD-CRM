"""
Внедрение сплошных силуэтов «Люди» и «Чат» в ting_icon_paths.js.

Правка ОДНОЙ строкой через точную замену значения ключа: прежняя версия
вставляла блок перед закрывающей скобкой и ломала файл (объект получал
элемент после `};`). Здесь ключи уже существуют (people, chat) — меняем
только их значения.

Запуск: python tools/apply_solid_icons.py
"""
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
SOLID = ROOT / "tests" / "reports" / "ting_desktop_clean" / "_solid_paths.json"
JS = ROOT / "public" / "assets" / "js" / "ting_icon_paths.js"

data = json.loads(SOLID.read_text(encoding="utf-8"))
src = JS.read_text(encoding="utf-8")

changed = []
for key in ("people", "chat"):
    paths = data.get(key) or []
    if not paths:
        print(f"ПРОВАЛ: нет путей для {key}")
        sys.exit(1)
    html = "".join(f'<path fill="currentColor" d="{p}"/>' for p in paths)
    if "<!--" in html or "'" in html:
        print(f"ПРОВАЛ: {key} содержит недопустимые символы")
        sys.exit(1)
    pattern = re.compile(r"(\n\s*" + key + r": ')[^']*(')", re.S)
    if not pattern.search(src):
        print(f"ПРОВАЛ: ключ {key} не найден в ting_icon_paths.js")
        sys.exit(1)
    src = pattern.sub(lambda m: m.group(1) + html + m.group(2), src, count=1)
    changed.append((key, len(paths), len(html)))
    print(f"{key:8} path-ов {len(paths)}, длина {len(html)}")

JS.write_text(src, encoding="utf-8")

check = JS.read_text(encoding="utf-8")
if "\ufffd" in check:
    print("ПРОВАЛ: U+FFFD")
    sys.exit(1)
for key in ("people", "chat"):
    frag = re.search(key + r": '([^']*)'", check)
    if not frag:
        print(f"ПРОВАЛ: {key} исчез")
        sys.exit(1)
    seg = frag.group(1)
    if seg.count("<path") != seg.count("fill="):
        print(f"ПРОВАЛ: {key} — path без fill")
        sys.exit(1)
    if "M-" in seg:
        print(f"ПРОВАЛ: {key} — отрицательный старт (уедет)")
        sys.exit(1)

print(f"\nPASS: заменены {len(changed)} иконки, кодировка чистая, отрицательных стартов нет")
