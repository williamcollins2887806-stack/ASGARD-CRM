#!/usr/bin/env python3
"""Визуализация всех 106 точек с номерами — понять, какие индексы за что отвечают.

Нужно, чтобы каркас рисовал рот по внутреннему контуру, а не только по внешнему.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    import cv2

    from core import load_image
    from core.landmarks106 import Landmark106
    from core.models import get_spec
    from core.scrfd import SCRFD

    img = load_image(ROOT / "tests" / "fixtures" / "einstein.jpg")
    face = max(SCRFD(get_spec()).detect(img), key=lambda f: f.area)
    pts = Landmark106().detect(img, face)
    if pts is None:
        print("нет точек")
        return 1

    # крупный кроп лица
    x1, y1, x2, y2 = [int(v) for v in face.bbox]
    pad = 30
    x1, y1 = max(0, x1 - pad), max(0, y1 - pad)
    x2, y2 = min(img.shape[1], x2 + pad), min(img.shape[0], y2 + pad)
    crop = img[y1:y2, x1:x2].copy()
    scale = 3.0
    crop = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)

    for i, p in enumerate(pts):
        cx = int((p[0] - x1) * scale)
        cy = int((p[1] - y1) * scale)
        if not (0 <= cx < crop.shape[1] and 0 <= cy < crop.shape[0]):
            continue
        color = (0, 255, 0) if i >= 96 else (0, 200, 255) if i >= 72 else (255, 180, 60)
        cv2.circle(crop, (cx, cy), 2, color, -1)
        cv2.putText(crop, str(i), (cx + 2, cy - 2),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.32, (255, 255, 255), 1, cv2.LINE_AA)

    out = ROOT / "_shots" / "landmarks106-numbered.jpg"
    cv2.imwrite(str(out), crop)
    print(f"сохранено: {out}")

    # печатаем координаты губ (96..105), чтобы понять форму
    print("\nточки губ (96..105):")
    for i in range(96, 106):
        print(f"  {i:3d}: x={pts[i][0]:7.1f} y={pts[i][1]:7.1f}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
