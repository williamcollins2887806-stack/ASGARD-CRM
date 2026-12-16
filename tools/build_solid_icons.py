"""
Настоящая заливка: из контурной иконки строим сплошной силуэт.

Почему не stroke: обводка делает линию толще, центр остаётся пустым. Здесь
другой принцип — берём ВНЕШНИЕ контуры пути и заливаем их целиком, а
внутренние «дырки» (зрачки, просветы) отбрасываем.

Как определяем, что контур внешний: каждый подпуть (кусок d между M) рендерим
отдельно и снимаем getBBox() в реальном браузере. Подпуть, чья рамка целиком
лежит внутри рамки другого, — это дырка. Остальные — внешние.

Ключевая деталь: каждый внешний подпуть отдаём ОТДЕЛЬНЫМ <path>. Отдельные
path-элементы заливаются независимо и не образуют дырок друг в друге —
именно поэтому не нужен fill-rule и не важна ориентация обхода.

Запуск: python tools/build_solid_icons.py
"""
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path(r"C:\Users\Nikita-ASGARD\Desktop\telemost-reference\icons"
           r"\icons-orbita.c00e42e0d677421f911ce95631b44c11.svg")
ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "tests" / "reports" / "ting_desktop_clean" / "_solid_build.json"

src = SRC.read_text(encoding="utf-8", errors="replace")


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


def split_subpaths(d):
    """Разбить d на подпути по команде M/m. Первый кусок тоже подпуть."""
    parts = re.split(r"(?=[Mm])", d)
    return [p.strip() for p in parts if p.strip()]


# Что превращаем в силуэт. chat имеет готовый solid — его и берём.
TARGETS = [
    ("people", "user-group-outline-md"),
    ("chat", "chat-group-solid-md"),   # готовый силуэт, обработка не нужна
    ("more", "more-horizontal-outline-md"),
]

report = {}
for key, sid in TARGETS:
    paths = symbol_paths(sid)
    if not paths:
        print(f"ПРОВАЛ: нет {sid}")
        sys.exit(1)
    subs = []
    for d in paths:
        subs.extend(split_subpaths(d))
    report[key] = {"sid": sid, "subpaths": subs}
    print(f"{key:8} {sid:28} path-ов {len(paths)}, подпутей {len(subs)}")

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
print(f"\nзаписано: {OUT}")
