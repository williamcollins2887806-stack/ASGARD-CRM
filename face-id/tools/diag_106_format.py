#!/usr/bin/env python3
"""Разбор формата выхода 2d106det: в каких координатах модель отдаёт точки."""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    import cv2
    import onnxruntime as ort

    from core import load_image
    from core.models import get_spec
    from core.scrfd import SCRFD

    img = load_image(ROOT / "tests" / "fixtures" / "einstein.jpg")
    det = SCRFD(get_spec())
    face = max(det.detect(img), key=lambda f: f.area)
    h, w = img.shape[:2]
    x1, y1, x2, y2 = face.bbox
    bw, bh = x2 - x1, y2 - y1
    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
    half = max(bw, bh) * 1.35 / 2

    src = np.array([[cx - half, cy - half], [cx + half, cy - half],
                    [cx + half, cy + half], [cx - half, cy + half]], dtype=np.float32)
    dst = np.array([[0, 0], [192, 0], [192, 192], [0, 192]], dtype=np.float32)
    m = cv2.getAffineTransform(src[:3], dst[:3])
    crop = cv2.warpAffine(img, m, (192, 192), borderMode=cv2.BORDER_REPLICATE)

    sess = ort.InferenceSession(str(ROOT / "models" / "2d106det.onnx"),
                                providers=["CPUExecutionProvider"])
    inp = sess.get_inputs()[0].name
    out_name = sess.get_outputs()[0].name

    print("вход модели:", [(i.name, i.shape, i.type) for i in sess.get_inputs()])
    print("выход модели:", [(o.name, o.shape) for o in sess.get_outputs()])

    # вариант 1: blobFromImage как обычно
    blob = cv2.dnn.blobFromImage(crop, 1.0 / 128.0, (192, 192), (127.5, 127.5, 127.5), swapRB=True)
    out = sess.run([out_name], {inp: blob})[0]
    print("\nвыход shape:", out.shape, "dtype:", out.dtype)
    flat = np.asarray(out).reshape(-1)
    print("первые 12 чисел:", np.round(flat[:12], 2))
    print("min/max выхода:", float(flat.min()), float(flat.max()))

    pts = flat.reshape(-1, 2)[:106]
    print("x диапазон:", float(pts[:, 0].min()), "..", float(pts[:, 0].max()))
    print("y диапазон:", float(pts[:, 1].min()), "..", float(pts[:, 1].max()))

    # сохраняем кроп, чтобы посмотреть глазами
    cv2.imwrite(str(ROOT / "_shots" / "crop106.jpg"), crop)
    print("кроп:", ROOT / "_shots" / "crop106.jpg")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
