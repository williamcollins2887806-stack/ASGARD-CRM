"""Построчная сверка прод-оболочек с локальными: только версии или что-то ещё."""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

PROD_DIR = Path(r"C:\Users\Nikita-ASGARD\Desktop\prod_shells")
LOCAL_ROOT = Path(".")

FILES = [
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/assets/js/ting_icons.js",
]


def norm(t):
    """Приводим все варианты записи версии к плейсхолдеру."""
    t = re.sub(r"\?v=[\d.]+", "?v=VER", t)
    t = re.sub(r"(SHELL_VERSION\s*=\s*['\"])[\d.]+", r"\1VER", t)
    t = re.sub(r"(ASGARD_SHELL_VERSION\s*=\s*['\"])[\d.]+", r"\1VER", t)
    t = re.sub(r"(var\s+VER\s*=\s*['\"])[\d.]+", r"\1VER", t)
    t = t.replace("\r\n", "\n")
    return t


print(f"{'файл':32} {'прод':>7} {'локал':>7}  вердикт")
print("-" * 78)

for f in FILES:
    p = PROD_DIR / f
    l = LOCAL_ROOT / f
    if not p.exists():
        print(f"{f:32} {'—':>7} {'—':>7}  нет прод-копии")
        continue
    pt = p.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff")
    lt = l.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff")

    if norm(pt) == norm(lt):
        pv = sorted(set(re.findall(r"20\.28\.\d+", pt)))[:2]
        lv = sorted(set(re.findall(r"20\.28\.\d+", lt)))[:2]
        print(f"{f:32} {str(pv):>7} {str(lv):>7}  только версия")
    else:
        print(f"{f:32} {'—':>7} {'—':>7}  ОТЛИЧАЕТСЯ КОДОМ")
        po = norm(pt).splitlines()
        lo = norm(lt).splitlines()
        shown = 0
        for i, (a, b) in enumerate(zip(po, lo)):
            if a != b and shown < 4:
                print(f"    строка {i+1}:")
                print(f"      прод : {a.strip()[:110]}")
                print(f"      локал: {b.strip()[:110]}")
                shown += 1
        if len(po) != len(lo):
            print(f"    строк: прод {len(po)}, локал {len(lo)}")
