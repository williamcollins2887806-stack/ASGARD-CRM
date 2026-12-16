#!/usr/bin/env python3
"""Почему «10 кадров плохие»: раскладываем метрики по кадрам.

Показывает по каждому кадру: размер лица, резкость лица и фона, яркость,
углы. Так видно, какой гейт валит кадр и адекватен ли порог.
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
    from core.models import get_spec
    from core.quality import QualityParams, brightness, sharpness
    from core.scrfd import SCRFD

    spec = get_spec()
    det = SCRFD(spec)
    params = QualityParams()

    paths = sys.argv[1:]
    if not paths:
        fixtures = ROOT / "tests" / "fixtures"
        paths = [str(p) for p in sorted(fixtures.glob("*.jpg"))]

    print(f"пороги: лицо>={params.min_face_px}px, резкость>={params.min_sharpness}, "
          f"яркость {params.min_brightness}..{params.max_brightness}, "
          f"yaw<={params.max_yaw}°\n")
    print(f"{'кадр':22s} {'лиц':>4} {'px':>6} {'резк':>7} {'фон':>7} {'ярк':>6} {'yaw':>6} {'roll':>6}  вердикт")

    for p in paths:
        try:
            img = load_image(p)
        except Exception as exc:  # noqa: BLE001
            print(f"{Path(p).name:22s} ошибка: {exc}")
            continue
        faces = det.detect(img)
        if not faces:
            print(f"{Path(p).name:22s} {0:4d}  лицо не найдено")
            continue
        face = max(faces, key=lambda f: f.area)
        x1, y1, x2, y2 = [int(v) for v in face.bbox]
        h, w = img.shape[:2]
        x1, y1 = max(0, x1), max(0, y1)
        crop = img[y1:min(h, y2), x1:min(w, x2)]
        face_sharp = sharpness(crop) if crop.size else 0.0
        bg_sharp = sharpness(img)
        face_px = min(face.width, face.height)
        bright = brightness(crop) if crop.size else 0.0
        pose = estimate_head_pose(face.kps, (w, h))

        problems = []
        if face_px < params.min_face_px:
            problems.append("мелкое")
        if face_sharp < params.min_sharpness:
            problems.append("смазано")
        if not (params.min_brightness <= bright <= params.max_brightness):
            problems.append("свет")
        if abs(pose["yaw"]) > params.max_yaw:
            problems.append("поворот")
        if abs(pose["roll"]) > params.max_roll:
            problems.append("наклон")

        verdict = "OK" if not problems else ", ".join(problems)
        print(f"{Path(p).name:22s} {len(faces):4d} {face_px:6.0f} {face_sharp:7.0f} {bg_sharp:7.0f} "
              f"{bright:6.0f} {pose['yaw']:6.1f} {pose['roll']:6.1f}  {verdict}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
