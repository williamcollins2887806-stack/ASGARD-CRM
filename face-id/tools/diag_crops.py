#!/usr/bin/env python3
"""Проверка кропов, которые использует e2e: какие гейты валят кадр."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    import cv2
    import numpy as np

    from core.align import estimate_head_pose
    from core.models import get_spec
    from core.quality import QualityParams, brightness, evaluate, sharpness
    from core.scrfd import SCRFD
    from tools.e2e_check import crop_face, need_images

    img_a, img_b = need_images()
    det = SCRFD(get_spec())
    params = QualityParams()

    for name, blob in (
        ("A (idx0, pad .45)", crop_face(img_a, 0)),
        ("A alt (pad .6)", crop_face(img_a, 0, pad=0.6)),
        ("B (einstein)", crop_face(img_b, 0)),
        ("C (idx2)", crop_face(img_a, 2)),
    ):
        img = cv2.imdecode(np.frombuffer(blob, np.uint8), cv2.IMREAD_COLOR)
        faces = det.detect(img)
        q = evaluate(img, faces, params)
        face = max(faces, key=lambda f: f.area) if faces else None
        pose = estimate_head_pose(face.kps, (img.shape[1], img.shape[0])) if face else {}
        x1, y1, x2, y2 = [int(v) for v in face.bbox] if face else (0, 0, 1, 1)
        crop = img[max(0, y1):y2, max(0, x1):x2]
        print(f"\n{name}: {img.shape[1]}×{img.shape[0]}, лиц={len(faces)}")
        if face:
            print(f"  px={min(face.width, face.height):.0f} резкость={sharpness(crop):.0f} "
                  f"яркость={brightness(crop):.0f} yaw={pose.get('yaw', 0):.1f} "
                  f"pitch={pose.get('pitch', 0):.1f} roll={pose.get('roll', 0):.1f}")
        print(f"  ok={q.ok} причины={q.reasons}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
