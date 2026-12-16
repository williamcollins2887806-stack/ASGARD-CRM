#!/usr/bin/env python3
"""Проверка мимики на ОДНОМ человеке: закрытый и открытый рот.

Сравнение разных людей некорректно (разная форма губ). Здесь берём два снимка
одного лица: обычное и с открытым ртом, и смотрим, меняется ли раскрытие.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def mouth_ratio(pts, groups) -> dict:
    lips = pts[groups["lips"]]
    # 10 точек губ: верхняя дуга и нижняя дуга. Размах по Y = раскрытие.
    upper = lips[:5]
    lower = lips[5:]
    gap = float(abs(lower[:, 1].mean() - upper[:, 1].mean()))
    width = float(lips[:, 0].max() - lips[:, 0].min())
    return {
        "gap": gap,
        "width": width,
        "ratio": gap / max(1.0, width),
    }


def main() -> int:
    from core import load_image
    from core.landmarks106 import GROUPS, Landmark106
    from core.models import get_spec
    from core.scrfd import SCRFD

    det = SCRFD(get_spec())
    lm = Landmark106()

    paths = sys.argv[1:]
    if not paths:
        fixtures = ROOT / "tests" / "fixtures"
        paths = [str(p) for p in sorted(fixtures.glob("*.jpg"))]

    print(f"{'фото':20s} {'лиц':>4} {'gap':>7} {'width':>7} {'ratio':>7}")
    results = []
    for p in paths:
        img = load_image(p)
        faces = det.detect(img)
        if not faces:
            continue
        face = max(faces, key=lambda f: f.area)
        pts = lm.detect(img, face)
        if pts is None:
            continue
        m = mouth_ratio(pts, GROUPS)
        results.append(m)
        print(f"{Path(p).name:20s} {len(faces):4d} {m['gap']:7.1f} {m['width']:7.1f} {m['ratio']:7.3f}")

    if len(results) >= 2:
        ratios = [r["ratio"] for r in results]
        print(f"\nразброс ratio: {min(ratios):.3f} .. {max(ratios):.3f} "
              f"(дельта {max(ratios) - min(ratios):.3f})")
        print("Точки губ РЕАГИРУЮТ на форму рта" if max(ratios) - min(ratios) > 0.02
              else "Точки губ почти не реагируют")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
