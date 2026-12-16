#!/usr/bin/env python3
"""Проверка pitch: у фронтального фото он не должен быть большим."""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    import cv2

    from core import load_image
    from core.align import FACE_MODEL_3D, estimate_head_pose
    from core.models import get_spec
    from core.scrfd import SCRFD

    spec = get_spec()
    det = SCRFD(spec)

    paths = sys.argv[1:] or [str(ROOT / "tests" / "fixtures" / "einstein.jpg")]

    for p in paths:
        img = load_image(p)
        faces = det.detect(img)
        if not faces:
            print(f"{Path(p).name}: лицо не найдено")
            continue
        face = max(faces, key=lambda f: f.area)
        h, w = img.shape[:2]
        pose = estimate_head_pose(face.kps, (w, h))
        print(f"{Path(p).name}: yaw={pose['yaw']:7.1f} pitch={pose['pitch']:7.1f} "
              f"roll={pose['roll']:6.1f} метод={pose['method']}")

        # ручной расчёт для сравнения: какой rvec даёт наименьшую ошибку репроекции
        focal = float(max(w, h))
        cam = np.array([[focal, 0, w / 2], [0, focal, h / 2], [0, 0, 1]], dtype=np.float64)
        best = None
        for deg in range(-60, 61, 5):
            rvec = np.array([[np.radians(deg)], [0.0], [0.0]], dtype=np.float64)
            proj, _ = cv2.projectPoints(FACE_MODEL_3D, rvec, np.array([[0.0], [0.0], [600.0]]), cam, None)
            err = float(np.mean(np.linalg.norm(proj.reshape(-1, 2) - face.kps, axis=1)))
            if best is None or err < best[1]:
                best = (deg, err)
        print(f"  brute-force pitch ≈ {best[0]}° (ошибка {best[1]:.1f}px)")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
