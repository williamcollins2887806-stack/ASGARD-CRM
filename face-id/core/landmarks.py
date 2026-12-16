"""Ориентиры лица для подсказки на экране (глаза, нос, рот, уши, овал).

Детектор даёт 5 точек, из них выводим остальное. Координаты нормализованы
к размеру кадра (0..1), чтобы фронтенд рисовал подсказку в любом масштабе —
и на живом видео, и на загруженном фото.

Зачем это в ядре, а не в UI: точки уже посчитаны при детекции, отдавать их
отдельным запросом — лишний круг. Плюс планшет сможет рисовать ту же подсказку.
"""

from __future__ import annotations

import numpy as np

from .scrfd import DetectedFace

# Порядок точек SCRFD/ArcFace: глаза, нос, углы рта.
POINT_NAMES = ("eye_left", "eye_right", "nose", "mouth_left", "mouth_right")


def landmarks_payload(
    img_bgr: np.ndarray,
    face: DetectedFace | None,
    *,
    extra_faces: list[DetectedFace] | None = None,
) -> dict | None:
    """Нормализованные ориентиры + овал лица.

    Возвращает None, если лица нет. Формат:
      {
        "size": {"w": 1280, "h": 960},
        "primary": {...5 точек + уши + овал...},
        "others": [ {...}, ... ]     # остальные лица, чтобы UI мог подсказать «в кадре двое»
      }
    """
    if face is None:
        return None

    h, w = img_bgr.shape[:2]
    if h <= 0 or w <= 0:
        return None

    def norm(pt) -> dict:
        return {"x": round(float(pt[0]) / w, 5), "y": round(float(pt[1]) / h, 5)}

    def one(f: DetectedFace) -> dict:
        kps = np.asarray(f.kps, dtype=np.float64)
        pts = {name: norm(kps[i]) for i, name in enumerate(POINT_NAMES)}

        x1, y1, x2, y2 = f.bbox
        eye_mid = (kps[0] + kps[1]) / 2.0
        mouth_mid = (kps[3] + kps[4]) / 2.0
        ear_y = float((eye_mid[1] + mouth_mid[1]) / 2.0)
        pts["ear_left"] = norm((x1, ear_y))
        pts["ear_right"] = norm((x2, ear_y))

        bw = float(x2 - x1)
        bh = float(y2 - y1)
        pts["oval"] = {
            "cx": round(float((x1 + x2) / 2.0) / w, 5),
            "cy": round(float((y1 + y2) / 2.0) / h, 5),
            "rx": round(bw / 2.0 / w, 5),
            "ry": round(bh / 2.0 / h, 5),
            "angle": 0.0,
        }

        # линия глаз: по ней видно наклон головы
        pts["eye_line"] = {
            "x1": pts["eye_left"]["x"], "y1": pts["eye_left"]["y"],
            "x2": pts["eye_right"]["x"], "y2": pts["eye_right"]["y"],
        }

        return {
            "bbox": {
                "x": round(float(x1) / w, 5),
                "y": round(float(y1) / h, 5),
                "w": round(bw / w, 5),
                "h": round(bh / h, 5),
            },
            "score": round(float(f.score), 4),
            "points": pts,
        }

    others = [one(f) for f in (extra_faces or []) if f is not face]
    return {"size": {"w": w, "h": h}, "primary": one(face), "others": others}


def guide_schema() -> dict:
    """Схема подсказки для UI: что рисовать и как подписывать.

    Отдаётся в /health, чтобы планшет и веб рисовали одинаково, а подписи
    не расползались по коду.
    """
    return {
        "points": [
            {"key": "eye_left", "label": "глаз"},
            {"key": "eye_right", "label": "глаз"},
            {"key": "nose", "label": "нос"},
            {"key": "mouth_left", "label": "рот"},
            {"key": "mouth_right", "label": "рот"},
            {"key": "ear_left", "label": "ухо"},
            {"key": "ear_right", "label": "ухо"},
        ],
        "shapes": ["oval", "eye_line", "ear_left", "ear_right"],
        "hint": "Совместите лицо с овалом: глаза на линии, нос в центре",
    }
