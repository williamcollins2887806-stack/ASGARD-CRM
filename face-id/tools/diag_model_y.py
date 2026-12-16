#!/usr/bin/env python3
"""Подбор знака оси Y в 3D-модели лица: у фронтального фото pitch должен быть ~0."""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def pose_with(model: np.ndarray, kps: np.ndarray, w: int, h: int) -> dict:
    import cv2

    focal = float(max(w, h))
    cam = np.array([[focal, 0, w / 2], [0, focal, h / 2], [0, 0, 1]], dtype=np.float64)
    ok, rvec, _ = cv2.solvePnP(model, kps, cam, np.zeros((4, 1)), flags=cv2.SOLVEPNP_SQPNP)
    if not ok:
        return {}
    rot, _ = cv2.Rodrigues(rvec)
    fwd = rot @ np.array([0.0, 0.0, 1.0])
    if fwd[2] < 0:
        rot = np.diag([-1.0, 1.0, -1.0]) @ rot
        fwd = rot @ np.array([0.0, 0.0, 1.0])
    yaw = float(np.degrees(np.arctan2(fwd[0], fwd[2])))
    pitch = float(np.degrees(np.arcsin(max(-1.0, min(1.0, -fwd[1])))))
    return {"yaw": yaw, "pitch": pitch}


def main() -> int:
    from core import load_image
    from core.models import get_spec
    from core.scrfd import SCRFD

    det = SCRFD(get_spec())
    paths = sys.argv[1:] or [str(ROOT / "tests" / "fixtures" / "einstein.jpg")]

    # два варианта модели: как сейчас (глаза +30) и с перевёрнутым Y
    model_a = np.array(
        [[-30.0, 30.0, -30.0], [30.0, 30.0, -30.0], [0.0, 0.0, 0.0],
         [-25.0, -30.0, -30.0], [25.0, -30.0, -30.0]], dtype=np.float64)
    model_b = model_a * np.array([1.0, -1.0, 1.0])

    for p in paths:
        img = load_image(p)
        faces = det.detect(img)
        if not faces:
            print(f"{Path(p).name}: нет лица")
            continue
        face = max(faces, key=lambda f: f.area)
        h, w = img.shape[:2]
        a = pose_with(model_a, face.kps, w, h)
        b = pose_with(model_b, face.kps, w, h)
        print(f"{Path(p).name}")
        print(f"  глаза +30 : yaw={a.get('yaw', 0):7.1f} pitch={a.get('pitch', 0):7.1f}")
        print(f"  глаза -30 : yaw={b.get('yaw', 0):7.1f} pitch={b.get('pitch', 0):7.1f}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
