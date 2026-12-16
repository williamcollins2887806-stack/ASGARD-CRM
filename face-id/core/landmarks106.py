"""106 точек лица (2d106det): контур, брови, нос, глаза, губы.

Зачем: 5 точек дают только положение лица — по ним нельзя нарисовать маску,
которая повторяет мимику. 106 точек включают контур губ, брови и веко, поэтому
каркас «открывает рот» вместе с человеком и обрисовывает уши по контуру.

Модель маленькая (5 МБ, вход 192×192), на CPU занимает ~15-25 мс — её можно
гонять прямо в живой подсказке.
"""

from __future__ import annotations

import os
from pathlib import Path

import numpy as np

from .models import MODELS_DIR
from .scrfd import DetectedFace

# Раскладка точек 2d106det (стандарт InsightFace).
# Индексы — в порядке модели; группы нужны, чтобы рисовать каркас по смыслу.
CONTOUR = list(range(0, 33))            # овал лица
EYEBROW_LEFT = list(range(33, 43))
EYEBROW_RIGHT = list(range(43, 53))
NOSE = list(range(53, 72))              # переносица → кончик → ноздри
EYE_LEFT = list(range(72, 84))
EYE_RIGHT = list(range(84, 96))
LIP_OUTER = list(range(96, 106))        # видимый контур губ
# внутренний контур губ модель не отдаёт, но внешний «раскрывается» вместе с ртом

GROUPS = {
    "contour": CONTOUR,
    "eyebrow_left": EYEBROW_LEFT,
    "eyebrow_right": EYEBROW_RIGHT,
    "nose": NOSE,
    "eye_left": EYE_LEFT,
    "eye_right": EYE_RIGHT,
    "lips": LIP_OUTER,
}


class Landmark106:
    """Детектор 106 точек. Один экземпляр на процесс (ONNX-сессия)."""

    def __init__(self, model_file: str = "2d106det.onnx", threads: int | None = None,
                 root: Path | None = None):
        import onnxruntime as ort

        path = (root or MODELS_DIR) / model_file
        if not path.exists():
            raise FileNotFoundError(
                f"Нет модели точек лица: {path}. Запусти tools/fetch_models.py"
            )

        so = ort.SessionOptions()
        so.intra_op_num_threads = int(threads or os.environ.get("FACE_ORT_THREADS", 2))
        so.inter_op_num_threads = 1
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        self.session = ort.InferenceSession(str(path), sess_options=so, providers=["CPUExecutionProvider"])
        self.input_name = self.session.get_inputs()[0].name
        self.output_name = self.session.get_outputs()[0].name

    def detect(self, img_bgr: np.ndarray, face: DetectedFace) -> np.ndarray | None:
        """106 точек в координатах ИСХОДНОГО кадра.

        img_bgr — полный кадр; face — детекция SCRFD (нужны только kps для
        выравнивания и bbox для кропа). Возвращает (106, 2) float32 или None.
        """
        import cv2

        crop, m = self._crop(img_bgr, face)
        if crop is None:
            return None

        blob = cv2.dnn.blobFromImage(
            crop, 1.0 / 128.0, (192, 192), (127.5, 127.5, 127.5), swapRB=True
        )
        out = self.session.run([self.output_name], {self.input_name: blob})[0]
        pts = np.asarray(out, dtype=np.float32).reshape(-1, 2)
        if pts.shape[0] < 106:
            return None
        pts = pts[:106]

        # Модель отдаёт координаты, нормализованные к 192 и сдвинутые в -1..1
        # (проверено: min/max ≈ -0.52..0.78). Значит: (v * 192 + 192) / 2.
        pts[:, 0] = (pts[:, 0] * 192.0 + 192.0) / 2.0
        pts[:, 1] = (pts[:, 1] * 192.0 + 192.0) / 2.0

        ones = np.ones((pts.shape[0], 1), dtype=np.float32)
        hom = np.hstack([pts, ones])
        back = hom @ m.T
        return back.astype(np.float32)

    def _crop(self, img_bgr: np.ndarray, face: DetectedFace):
        """Кроп вокруг лица с полями — как в референсной реализации InsightFace."""
        import cv2

        h, w = img_bgr.shape[:2]
        x1, y1, x2, y2 = face.bbox
        bw = x2 - x1
        bh = y2 - y1
        if bw <= 1 or bh <= 1:
            return None, None

        # масштаб и центр: чуть больше лица, чтобы влезли уши и подбородок
        scale = 1.35
        cx = (x1 + x2) / 2.0
        cy = (y1 + y2) / 2.0
        half = max(bw, bh) * scale / 2.0

        src = np.array(
            [
                [cx - half, cy - half],
                [cx + half, cy - half],
                [cx + half, cy + half],
                [cx - half, cy + half],
            ],
            dtype=np.float32,
        )
        dst = np.array(
            [[0, 0], [192, 0], [192, 192], [0, 192]], dtype=np.float32
        )
        # прямой перенос кадр→192 и обратный матрица для возврата точек
        m = cv2.getAffineTransform(src[:3], dst[:3])
        crop = cv2.warpAffine(img_bgr, m, (192, 192), flags=cv2.INTER_LINEAR,
                              borderMode=cv2.BORDER_REPLICATE)

        inv = cv2.invertAffineTransform(m)
        return crop, inv


def landmarks_payload_106(
    img_bgr: np.ndarray,
    points: np.ndarray,
    *,
    extra_faces: list[tuple[DetectedFace, np.ndarray]] | None = None,
) -> dict | None:
    """Нормализованные (0..1) 106 точек + группы для отрисовки каркаса."""
    if points is None or len(points) < 106:
        return None

    h, w = img_bgr.shape[:2]
    if h <= 0 or w <= 0:
        return None

    def norm(p: np.ndarray) -> dict:
        return {"x": round(float(p[0]) / w, 5), "y": round(float(p[1]) / h, 5)}

    def one(pts: np.ndarray) -> dict:
        all_pts = [norm(p) for p in pts]
        groups = {name: idx for name, idx in GROUPS.items()}
        return {
            "points": all_pts,
            "groups": groups,
            "bbox": {
                "x": round(float(pts[:, 0].min()) / w, 5),
                "y": round(float(pts[:, 1].min()) / h, 5),
                "w": round(float(pts[:, 0].max() - pts[:, 0].min()) / w, 5),
                "h": round(float(pts[:, 1].max() - pts[:, 1].min()) / h, 5),
            },
        }

    out = {
        "size": {"w": w, "h": h},
        "count": 106,
        "primary": one(points),
        "others": [one(pts) for _face, pts in (extra_faces or []) if pts is not None],
    }
    return out
