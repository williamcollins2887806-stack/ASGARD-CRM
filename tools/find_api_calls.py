"""Какие API-эндпоинты зовут 5 неотслеживаемых файлов.

Если эндпоинта нет в прод-бэкенде (его код = коммит 76fd787c), файл на проде
будет валиться в 404 на своих запросах. Это и есть настоящий риск заливки.
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FILES = [
    "public/assets/js/meet_api.js",
    "public/assets/js/meeting_card.js",
    "public/assets/js/protocol_editor.js",
    "public/assets/js/protocols_page.js",
]

# Пути API: "/api/..." в строках
api_re = re.compile(r"['\"`](/api/[a-zA-Z0-9/_\-\[\]{}.:]*)['\"`]")

all_paths = set()
per_file = {}
for f in FILES:
    text = Path(f).read_text(encoding="utf-8", errors="replace")
    found = set(api_re.findall(text))
    per_file[f] = found
    all_paths |= found

print("=== эндпоинты, которые зовут файлы ===")
for f, paths in per_file.items():
    print(f"\n{f}  ({len(paths)})")
    for p in sorted(paths):
        print("   ", p)

print(f"\n=== уникальных эндпоинтов: {len(all_paths)} ===")
for p in sorted(all_paths):
    print("  ", p)
