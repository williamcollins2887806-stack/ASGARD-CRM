#!/usr/bin/env python3
"""106 точек на разных ракурсах: держатся ли они при повороте головы.

Если точки «съезжают» при повороте — маска будет ломаться. Проверяем
на групповом снимке, где есть лица под разными углами.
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
    from core.align import estimate_head_pose
    from core.landmarks106 import Landmark106
    from core.models import get_spec
    from core.scrfd import SCRFD

    det = SCRFD(get_spec())
    lm = Landmark106()

    img = load_image(ROOT / "tests" / "fixtures" / "t1.jpg")
    faces = det.detect(img)
    faces.sort(key=lambda f: f.area, reverse=True)

    vis = img.copy()
    print(f"лиц в кадре: {len(faces)}\n")

    for i, face in enumerate(faces[:6]):
        pose = estimate_head_pose(face.kps, (img.shape[1], img.shape[0]))
        pts = lm.detect(img, face)
        if pts is None:
            print(f"лицо {i}: точки не получены")
            continue

        # насколько точки покрывают bbox лица (должно быть ~1.0, не 0.01)
        x1, y1, x2, y2 = face.bbox
        span_x = (pts[:, 0].max() - pts[:, 0].min()) / max(1, x2 - x1)
        span_y = (pts[:, 1].max() - pts[:, 1].min()) / max(1, y2 - y1)
        ok = 0.7 < span_x < 1.5 and 0.7 < span_y < 1.5

        print(f"лицо {i}: yaw={pose['yaw']:7.1f}°  точек={len(pts)}  "
              f"покрытие={span_x:.2f}×{span_y:.2f}  {'OK' if ok else 'СЪЕХАЛИ'}")

        color = [(0, 255, 0), (0, 200, 255), (255, 160, 0), (255, 60, 200),
                 (0, 255, 200), (200, 200, 255)][i % 6]
        for p in pts:
            cv2.circle(vis, (int(p[0]), int(p[1])), 1, color, -1)
        # контур лица — линией
        for a, b in zip(range(32), range(1, 33)):
            cv2.line(vis, (int(pts[a][0]), int(pts[a][1])),
                     (int(pts[b][0]), int(pts[b][1])), color, 1)

    out = ROOT / "_shots" / "landmarks106-angles.jpg"
    cv2.imwrite(str(out), vis)
    print(f"\nразметка: {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
