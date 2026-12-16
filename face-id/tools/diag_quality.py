#!/usr/bin/env python3
"""Диагностика гейтов качества на конкретном кадре: что именно не проходит."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    from tools.e2e_check import crop_face, need_images
    from core import load_image
    from core.quality import QualityParams, evaluate
    from core.scrfd import SCRFD
    from core.models import get_spec

    a, b = need_images()
    spec = get_spec()
    det = SCRFD(spec)

    for name, blob, src in (("A", crop_face(a, 0), a), ("B", crop_face(b, 0), b)):
        import cv2
        import numpy as np

        img = cv2.imdecode(np.frombuffer(blob, np.uint8), cv2.IMREAD_COLOR)
        faces = det.detect(img)
        q = evaluate(img, faces, QualityParams())
        print(f"\n=== кадр {name}: {img.shape[1]}x{img.shape[0]}, лиц={len(faces)}")
        print("  ok:", q.ok)
        for k, v in q.metrics.items():
            print(f"  {k:12s} {v:.2f}")
        for k, v in q.checks.items():
            print(f"  {k:12s} {'OK' if v else 'FAIL'}")
        for r in q.reasons:
            print("   ↳", r)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
