"""Сверка локальных ting-файлов с продом: что заливать, что нельзя трогать."""
import hashlib
import re
import subprocess
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

PROD = {
    "public/index.html": "623b0d0a3de1a06c67c5bab54d2b8802",
    "public/sw.js": "be7e9d0a83c80c19dba529510c085344",
    "public/h/index.html": "79b36145fe8c32c9e0e1a1533d29aa6d",
    "public/h/sw.js": "d06a2c018754c9c77ab05dab719c6a4a",
    "public/ting/index.html": "6e73edb3c1c8a9d18b5be7d65a4ff76d",
    "public/ting-tv/index.html": "cc3aab7f259f54d94a191eb8b6c62143",
    "public/assets/js/ting_icons.js": "6960012f33f74a93801007832942d8a9",
    "public/assets/js/ting_icon_paths.js": None,
    "public/assets/icons/ting-sprite.svg": None,
}

FILES = list(PROD) + [
    "public/assets/js/ting_page.js",
    "public/assets/css/ting.css",
    "public/assets/css/ting-tv.css",
    "public/assets/js/ting_media_profile.js",
]


def md5(path):
    p = Path(path)
    if not p.exists():
        return None
    return hashlib.md5(p.read_bytes()).hexdigest()


print(f"{'файл':44} {'локально':34} {'прод':12} {'git':8} статус")
print("-" * 118)

for f in FILES:
    local = md5(f)
    prod = PROD.get(f, "?")
    # в git?
    in_git = subprocess.run(["git", "cat-file", "-e", "HEAD:" + f],
                            capture_output=True).returncode == 0
    dirty = subprocess.run(["git", "diff", "--quiet", "HEAD", "--", f],
                           capture_output=True).returncode != 0
    if local is None:
        status = "НЕТ ЛОКАЛЬНО"
    elif prod is None:
        status = "НЕТ НА ПРОДЕ -> залить"
    elif prod == "?":
        status = "прод не сверял"
    elif local == prod:
        status = "совпадает"
    else:
        status = "РАСХОДИТСЯ"
    gitstate = ("dirty" if dirty else ("tracked" if in_git else "untracked"))
    print(f"{f:44} {str(local)[:32]:34} {str(prod)[:10]:12} {gitstate:8} {status}")
