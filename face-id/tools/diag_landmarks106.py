#!/usr/bin/env python3
"""Проверка 106 точек: рисуем их на реальном фото и смотрим, что попадают по лицу."""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    import cv2

    from core import load_image
    from core.landmarks106 import Landmark106, GROUPS
    from core.models import get_spec
    from core.scrfd import SCRFD

    fixtures = ROOT / "tests" / "fixtures"
    paths = sys.argv[1:] or [str(fixtures / "einstein.jpg")]

    det = SCRFD(get_spec())
    lm106 = Landmark106()

    import time

    for p in paths:
        img = load_image(p)
        faces = det.detect(img)
        if not faces:
            print(f"{Path(p).name}: нет лица")
            continue
        face = max(faces, key=lambda f: f.area)

        t0 = time.perf_counter()
        pts = lm106.detect(img, face)
        ms = (time.perf_counter() - t0) * 1000

        if pts is None:
            print(f"{Path(p).name}: точки не получены")
            continue

        print(f"{Path(p).name}: 106 точек за {ms:.1f} мс")
        print(f"  диапазон x: {pts[:,0].min():.0f}..{pts[:,0].max():.0f} "
              f"(кадр 0..{img.shape[1]})")
        print(f"  диапазон y: {pts[:,1].min():.0f}..{pts[:,1].max():.0f} "
              f"(кадр 0..{img.shape[0]})")

        # проверяем, что точки в пределах разумного (не уехали за кадр)
        inside = ((pts[:, 0] >= -20) & (pts[:, 0] <= img.shape[1] + 20)
                  & (pts[:, 1] >= -20) & (pts[:, 1] <= img.shape[0] + 20)).mean()
        print(f"  точек в кадре: {inside * 100:.1f}%")

        # рисуем: контур, брови, губы, глаза — разными цветами
        vis = img.copy()
        colors = {
            "contour": (255, 200, 60),
            "eyebrow_left": (60, 255, 120),
            "eyebrow_right": (60, 255, 120),
            "nose": (255, 120, 60),
            "eye_left": (255, 255, 255),
            "eye_right": (255, 255, 255),
            "lips": (80, 120, 255),
        }
        for name, idx in GROUPS.items():
            for i in idx:
                cv2.circle(vis, (int(pts[i, 0]), int(pts[i, 1])), 2, colors[name], -1)

        out_dir = ROOT / "_shots"
        out_dir.mkdir(exist_ok=True)
        out = out_dir / f"landmarks106-{Path(p).stem}.jpg"
        cv2.imwrite(str(out), vis)
        print(f"  разметка: {out}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
