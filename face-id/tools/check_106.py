#!/usr/bin/env python3
"""Проверка 106 точек на конкретном кадре (для прода и локального стенда)."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    from core.engine import get_engine
    from core.scrfd import load_image

    path = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "tests" / "fixtures" / "einstein.jpg"
    if not path.exists():
        print(f"нет файла {path}")
        return 1

    img = load_image(path)
    engine = get_engine()
    res = engine.analyze_landmarks(img, max_side=640)

    print(f"файл: {path.name}")
    print(f"лиц: {res['faces_count']}")
    print(f"точек в ответе: {res['landmarks_count']}")
    lm = res.get("landmarks") or {}
    primary = lm.get("primary") or {}
    pts = primary.get("points") or []
    print(f"длина массива точек: {len(pts)}")
    if pts:
        xs = [p["x"] for p in pts]
        ys = [p["y"] for p in pts]
        print(f"диапазон x: {min(xs):.3f}..{max(xs):.3f}")
        print(f"диапазон y: {min(ys):.3f}..{max(ys):.3f}")
    ok = res["landmarks_count"] >= 106 and len(pts) == 106
    print("PASS: 106 точек" if ok else "FAIL: точек меньше 106")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
