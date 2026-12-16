"""Гейты качества кадра: понятная причина отказа вместо «не распознано».

Каждый гейт возвращает код + человекочитаемый текст. UI показывает именно текст,
чтобы оператор понимал, что поправить: свет, дистанцию, ракурс, «влезло два лица».

Пороги приходят из настроек стенда (settings), а не зашиты в код: иначе настройки
в БД существовали бы только на бумаге.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .align import estimate_head_pose, estimate_pose
from .scrfd import DetectedFace


@dataclass(frozen=True)
class QualityParams:
    min_face_px: int = 90
    min_det_score: float = 0.45
    min_sharpness: float = 45.0
    min_brightness: float = 25.0
    max_brightness: float = 240.0
    # Рабочие снимаются спереди и под 45° в обе стороны — профиль до 60°
    # должен приниматься, а не считаться «не тем кадром».
    max_yaw: float = 60.0
    max_roll: float = 35.0
    max_pitch: float = 30.0

    @classmethod
    def from_settings(cls, settings: dict[str, str]) -> "QualityParams":
        """Собрать из settings БД; битое значение не должно ронять API."""

        def num(key: str, default: float, cast=float):
            try:
                return cast(settings.get(key, default))
            except (TypeError, ValueError):
                return default

        return cls(
            min_face_px=num("min_face_px", cls.min_face_px, int),
            min_det_score=num("min_det_score", cls.min_det_score),
            min_sharpness=num("min_sharpness", cls.min_sharpness),
            min_brightness=num("min_brightness", cls.min_brightness),
            max_brightness=num("max_brightness", cls.max_brightness),
            max_yaw=num("max_yaw", cls.max_yaw),
            max_roll=num("max_roll", cls.max_roll),
            max_pitch=num("max_pitch", cls.max_pitch),
        )


@dataclass
class QualityResult:
    ok: bool
    checks: dict[str, bool] = field(default_factory=dict)
    reasons: list[str] = field(default_factory=list)
    metrics: dict[str, float] = field(default_factory=dict)
    pose: dict | None = None

    def as_dict(self) -> dict:
        return {
            "ok": self.ok,
            "checks": self.checks,
            "reasons": self.reasons,
            "metrics": {k: round(float(v), 3) for k, v in self.metrics.items()},
            "pose": self.pose,
        }


def sharpness(img_bgr: np.ndarray) -> float:
    """Variance of Laplacian по серому. Ниже ~100 — смазано/темно."""
    import cv2

    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def brightness(img_bgr: np.ndarray) -> float:
    import cv2

    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    return float(gray.mean())


def face_region(img_bgr: np.ndarray, face: DetectedFace, pad: float = 0.25) -> np.ndarray:
    """Кроп лица с полями (для оценки резкости именно лица, а не фона)."""
    h, w = img_bgr.shape[:2]
    x1, y1, x2, y2 = face.bbox
    bw, bh = x2 - x1, y2 - y1
    x1 = int(max(0, x1 - bw * pad))
    y1 = int(max(0, y1 - bh * pad))
    x2 = int(min(w, x2 + bw * pad))
    y2 = int(min(h, y2 + bh * pad))
    if x2 <= x1 or y2 <= y1:
        return img_bgr
    return img_bgr[y1:y2, x1:x2]


def evaluate(
    img_bgr: np.ndarray,
    faces: list[DetectedFace],
    params: QualityParams | None = None,
) -> QualityResult:
    p = params or QualityParams()
    res = QualityResult(ok=True)

    if not faces:
        res.ok = False
        res.checks["face_found"] = False
        res.reasons.append("Лицо не найдено. Подойдите ближе и смотрите в камеру.")
        return res

    res.checks["face_found"] = True

    if len(faces) > 1:
        res.checks["single_face"] = False
        res.ok = False
        res.reasons.append(f"В кадре {len(faces)} лица. Проверяйте по одному.")
    else:
        res.checks["single_face"] = True

    face = max(faces, key=lambda f: f.area)
    # PnP: настоящие углы, иначе профиль под 45° считался «прямым лицом»
    pose = estimate_head_pose(face.kps, (img_bgr.shape[1], img_bgr.shape[0]))
    yaw = pose["yaw"]
    pitch = pose["pitch"]
    roll = pose["roll"]
    crop = face_region(img_bgr, face)
    sharp = sharpness(crop)
    bright = brightness(crop)

    res.metrics.update(
        {
            "det_score": face.score,
            "face_px": min(face.width, face.height),
            "sharpness": sharp,
            "brightness": bright,
            "yaw": yaw,
            "pitch": pitch,
            "roll": roll,
            "faces": float(len(faces)),
        }
    )
    res.pose = pose

    if face.score < p.min_det_score:
        res.checks["det_score"] = False
        res.ok = False
        res.reasons.append("Лицо видно неуверенно. Больше света, смотрите прямо.")
    else:
        res.checks["det_score"] = True

    if min(face.width, face.height) < p.min_face_px:
        res.checks["face_size"] = False
        res.ok = False
        res.reasons.append("Лицо слишком мелкое. Подойдите ближе или поднесите телефон.")
    else:
        res.checks["face_size"] = True

    if sharp < p.min_sharpness:
        res.checks["sharpness"] = False
        res.ok = False
        res.reasons.append("Кадр смазан. Держите телефон ровно и не двигайтесь в момент снимка.")
    else:
        res.checks["sharpness"] = True

    if bright < p.min_brightness:
        res.checks["brightness"] = False
        res.ok = False
        res.reasons.append("Темно. Встаньте к свету или включите лампу.")
    elif bright > p.max_brightness:
        res.checks["brightness"] = False
        res.ok = False
        res.reasons.append("Пересвет. Уберите лампу/солнце из-за спины камеры.")
    else:
        res.checks["brightness"] = True

    # Ракурс — не ошибка оператора: рабочие снимаются «спереди и под 45°».
    # Бракуем только когда лицо почти в профиль и идентификация ненадёжна.
    if abs(yaw) > p.max_yaw:
        res.checks["yaw"] = False
        res.ok = False
        res.reasons.append(
            f"Голова слишком сильно повёрнута ({abs(yaw):.0f}°). "
            f"Допустимо до {p.max_yaw:.0f}° — повернитесь чуть к камере."
        )
    else:
        res.checks["yaw"] = True

    if abs(pitch) > p.max_pitch:
        res.checks["pitch"] = False
        res.ok = False
        res.reasons.append("Голова сильно опущена или поднята. Смотрите на камеру.")
    else:
        res.checks["pitch"] = True

    if abs(roll) > p.max_roll:
        res.checks["roll"] = False
        res.ok = False
        res.reasons.append("Голова наклонена. Держите ровно.")
    else:
        res.checks["roll"] = True

    return res
