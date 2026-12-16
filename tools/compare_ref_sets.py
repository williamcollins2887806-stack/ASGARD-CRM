"""Сравнение наборов ссылок: прод index.html против локального.

Ищем ссылки, которые есть ТОЛЬКО в локальном — они станут новыми 404,
если файла нет на проде.
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

PROD = Path(r"C:\Users\Nikita-ASGARD\Desktop\prod_shells")

ON_PROD_MISSING = {
    "assets/css/meet.css",
    "assets/js/meet_api.js",
    "assets/js/meeting_card.js",
    "assets/js/protocol_editor.js",
    "assets/js/protocols_page.js",
    "assets/js/ting_icon_paths.js",
    "assets/icons/ting-sprite.svg",
}


def refs(path):
    t = Path(path).read_text(encoding="utf-8", errors="replace")
    found = re.findall(r'(?:src|href)="(?:/?)(assets/[^"?]+)', t)
    return {f for f in found}


for name in ["public/index.html", "public/ting/index.html", "public/ting-tv/index.html"]:
    prod = refs(PROD / name)
    local = refs(name)
    only_local = local - prod
    only_prod = prod - local
    print(f"\n=== {name} ===")
    print(f"  прод: {len(prod)} ссылок, локал: {len(local)}")

    new_broken = sorted(only_local & ON_PROD_MISSING)
    print(f"  только в локале ({len(only_local)}):", sorted(only_local)[:10] or "нет")
    print(f"  только в проде ({len(only_prod)}):", sorted(only_prod)[:10] or "нет")

    # Проверим, существует ли локально каждый новый файл
    if only_local:
        missing_locally = [f for f in only_local if not Path("public/" + f).exists()]
        print(f"  из них нет локально: {missing_locally or 'нет'}")
        print(f"  из них нет на проде: {sorted(only_local & ON_PROD_MISSING) or 'нет'}")
