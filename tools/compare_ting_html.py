"""ting/index.html и ting-tv/index.html: только версия или есть содержательные отличия."""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

PAIRS = [
    (r"C:\Users\Nikita-ASGARD\Desktop\prod_ting_index.html", "public/ting/index.html"),
    (r"C:\Users\Nikita-ASGARD\Desktop\prod_tingtv_index.html", "public/ting-tv/index.html"),
]


def norm(t):
    t = re.sub(r"\?v=[\d.]+", "?v=VER", t)
    t = re.sub(r"(SHELL_VERSION\s*=\s*['\"])[\d.]+", r"\1VER", t)
    t = t.replace("\r\n", "\n").lstrip("\ufeff")
    return t


for prod_path, local_path in PAIRS:
    pt = Path(prod_path).read_text(encoding="utf-8", errors="replace")
    lt = Path(local_path).read_text(encoding="utf-8", errors="replace")
    print(f"\n=== {local_path} ===")
    print(f"  прод {len(pt)} Б, локал {len(lt)} Б")
    if norm(pt) == norm(lt):
        print("  ТОЛЬКО ВЕРСИЯ -> можно заливать локальный")
        continue
    print("  ЕСТЬ ОТЛИЧИЯ:")
    po, lo = norm(pt).splitlines(), norm(lt).splitlines()
    shown = 0
    for i, (a, b) in enumerate(zip(po, lo)):
        if a != b and shown < 6:
            print(f"    строка {i+1}:")
            print(f"      прод : {a.strip()[:110]}")
            print(f"      локал: {b.strip()[:110]}")
            shown += 1
    if len(po) != len(lo):
        print(f"    строк: прод {len(po)}, локал {len(lo)}")
