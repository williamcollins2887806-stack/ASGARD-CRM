"""Что прод index.html ссылается, но на проде не существует.

Если прод уже ссылается на отсутствующие файлы — там 404 прямо сейчас,
и заливка этих файлов ЧИНИТ прод, а не ломает.
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

PROD = Path(r"C:\Users\Nikita-ASGARD\Desktop\prod_shells")

CHECK = [
    "assets/css/meet.css",
    "assets/js/meet_api.js",
    "assets/js/meeting_card.js",
    "assets/js/protocol_editor.js",
    "assets/js/protocols_page.js",
    "assets/js/ting_icon_paths.js",
    "assets/icons/ting-sprite.svg",
]

for html_name in ["public/index.html", "public/ting/index.html", "public/ting-tv/index.html"]:
    p = PROD / html_name
    if not p.exists():
        continue
    t = p.read_text(encoding="utf-8", errors="replace")
    print(f"\n=== ПРОД {html_name} ===")
    for c in CHECK:
        # ищем ссылку на файл (с ?v= или без)
        pat = re.escape(c.split("/")[-1])
        hits = re.findall(r'(?:src|href)="[^"]*' + pat + r'[^"]*"', t)
        if hits:
            print(f"  ССЫЛАЕТСЯ на {c}")
            for h in hits[:2]:
                print(f"      {h[:100]}")
