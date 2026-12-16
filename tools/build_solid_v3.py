"""
Сборка сплошных силуэтов с замыканием незамкнутых фигур.

Прошлая версия заливала подпути как есть. Но правый торс в user-group — это
НЕЗАМКНУТАЯ дуга (нет Z, начало и конец в разных точках). Заливка такой формы
даёт серп: закрашивается узкая область вдоль дуги, а «тело» фигуры остаётся
пустым — именно это видно в доке как «туловище не залито».

Правка: перед заливкой добавляем Z. Дуговая форма замыкается по хорде и
закрашивает внутренность целиком.

Запуск: python tools/build_solid_v3.py
"""
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
SOLID = ROOT / "tests" / "reports" / "ting_desktop_clean" / "_solid_paths.json"
OUT = ROOT / "tests" / "reports" / "ting_desktop_clean" / "_solid_closed.json"

data = json.loads(SOLID.read_text(encoding="utf-8"))

# Подпути, которые надо замкнуть, потому что они нарисованы незамкнутой дугой.
# Определяем по факту: нет Z в конце. Круглые контуры (головы) уже замкнуты
# через дуги-эллипсы и заливке не нуждаются в Z — но Z им не вредит.
out = {}
for key, paths in data.items():
    fixed = []
    closed = 0
    for p in paths:
        s = p.strip()
        if not re.search(r"[Zz]\s*$", s):
            s = s + " Z"
            closed += 1
        fixed.append(s)
    out[key] = fixed
    print(f"{key:8} путей {len(paths)}, добавлено Z: {closed}")

OUT.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
print(f"\nзаписано: {OUT}")
