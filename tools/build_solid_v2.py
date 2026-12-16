"""
Разбор контурной иконки на ОТДЕЛЬНЫЕ подпути — по одному на каждую M.

ДЕФЕКТ предыдущей версии. Я разделял подпути только после `z`, а в исходных
d контуры разделены просто повторным `M`/`m` БЕЗ закрытия `z`. В результате
внешний контур головы и её внутренний круг (дырка) оказывались в ОДНОМ
<path>. При заливке внутренний контур вырезал дырку — головы оставались
полыми, туловище справа тоже.

ПРАВИЛО: новый подпуть начинается на КАЖДОЙ команде M/m. Относительный `m`
пересчитываем в абсолютный M по текущей точке, чтобы подпуть можно было
отдать отдельным <path> без сдвига.

Запуск: python tools/build_solid_v2.py
"""
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
SRC = Path(r"C:\Users\Nikita-ASGARD\Desktop\telemost-reference\icons"
           r"\icons-orbita.c00e42e0d677421f911ce95631b44c11.svg")
OUT = ROOT / "tests" / "reports" / "ting_desktop_clean" / "_solid_final.json"

src = SRC.read_text(encoding="utf-8", errors="replace")

ARGS = {"m": 2, "l": 2, "h": 1, "v": 1, "c": 6, "s": 4, "q": 4, "t": 2, "a": 7, "z": 0}


def symbol_paths(sid):
    m = re.search(r'<symbol id="' + re.escape(sid) + r'"[^>]*>(.*?)</symbol>', src, re.S)
    if not m:
        return None
    out = []
    for p in re.findall(r"<path[^>]*?/>", m.group(1)):
        d = re.search(r'd="([^"]+)"', p)
        if d:
            out.append(d.group(1))
    return out


def fmt(*vals):
    return " ".join(f"{v:.4f}".rstrip("0").rstrip(".") or "0" for v in vals)


def split_all(d):
    """
    Разбить d на подпути: новая граница — на каждой M/m.
    Все стартовые точки приводим к абсолютным M.
    """
    tokens = re.findall(r"[a-zA-Z][^a-zA-Z]*", d)
    cx = cy = 0.0
    subs = []
    cur = []
    prev_was_z = True

    def flush():
        nonlocal cur
        if cur:
            subs.append("".join(cur).strip())
        cur = []

    for tok in tokens:
        cmd = tok[0]
        low = cmd.lower()
        nums = [float(x) for x in re.findall(r"[-+]?[0-9]*\.?[0-9]+(?:[eE][-+]?\d+)?", tok[1:])]
        n = ARGS.get(low, 0)

        if low == "z":
            cur.append("Z ")
            prev_was_z = True
            continue

        if n == 0:
            continue

        i = 0
        while i + n <= len(nums):
            a = nums[i:i + n]
            i += n
            rel = cmd.islower()

            if low == "m":
                ax = cx + a[0] if rel else a[0]
                ay = cy + a[1] if rel else a[1]
                # каждая M/m — начало нового подпутя
                flush()
                cur.append(f"M{fmt(ax, ay)} ")
                cx, cy = ax, ay
                prev_was_z = False
                # дополнительные пары после m/m — обычные lineto
                while i + 1 < len(nums):
                    lx = cx + nums[i] if rel else nums[i]
                    ly = cy + nums[i + 1] if rel else nums[i + 1]
                    i += 2
                    cur.append(f"L{fmt(lx, ly)} ")
                    cx, cy = lx, ly
                continue

            if low == "l":
                cur.append(("l" if rel else "L") + fmt(*a) + " ")
                cx, cy = (cx + a[0], cy + a[1]) if rel else (a[0], a[1])
            elif low == "h":
                cur.append(("h" if rel else "H") + fmt(a[0]) + " ")
                cx = cx + a[0] if rel else a[0]
            elif low == "v":
                cur.append(("v" if rel else "V") + fmt(a[0]) + " ")
                cy = cy + a[0] if rel else a[0]
            elif low == "c":
                cur.append(("c" if rel else "C") + fmt(*a) + " ")
                cx, cy = (cx + a[4], cy + a[5]) if rel else (a[4], a[5])
            elif low == "s":
                cur.append(("s" if rel else "S") + fmt(*a) + " ")
                cx, cy = (cx + a[2], cy + a[3]) if rel else (a[2], a[3])
            elif low == "q":
                cur.append(("q" if rel else "Q") + fmt(*a) + " ")
                cx, cy = (cx + a[2], cy + a[3]) if rel else (a[2], a[3])
            elif low == "t":
                cur.append(("t" if rel else "T") + fmt(*a) + " ")
                cx, cy = (cx + a[0], cy + a[1]) if rel else (a[0], a[1])
            elif low == "a":
                cur.append(("a" if rel else "A") + fmt(*a) + " ")
                cx, cy = (cx + a[5], cy + a[6]) if rel else (a[5], a[6])
            prev_was_z = False
    flush()
    return subs


TARGETS = [
    ("people", "user-group-outline-md"),
    ("chat", "chat-group-solid-md"),
]

result = {}
for key, sid in TARGETS:
    paths = symbol_paths(sid)
    if not paths:
        print(f"ПРОВАЛ: нет {sid}")
        sys.exit(1)
    subs = []
    for d in paths:
        subs.extend(split_all(d))
    result[key] = subs
    print(f"{key:8} {sid:26} подпутей: {len(subs)}")
    for s in subs:
        print(f"   {s[:78]}...")

OUT.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
print(f"\nзаписано: {OUT}")
