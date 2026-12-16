"""Выравнивание лица по 5 точкам (similarity transform → 112×112)."""

from __future__ import annotations

import numpy as np

# Канонический шаблон ArcFace для входа 112×112.
ARCFACE_DST_112 = np.array(
    [
        [38.2946, 51.6963],  # левый глаз
        [73.5318, 51.5014],  # правый глаз
        [56.0252, 71.7366],  # нос
        [41.5493, 92.3655],  # левый угол рта
        [70.7299, 92.2041],  # правый угол рта
    ],
    dtype=np.float32,
)


def template(size: int = 112) -> np.ndarray:
    if size == 112:
        return ARCFACE_DST_112.copy()
    return ARCFACE_DST_112 * (float(size) / 112.0)


def umeyama(src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    """Оценка подобия (scale + rotation + translation) без RANSAC — детерминированно.

    Возвращает матрицу 2×3 для cv2.warpAffine.
    """
    src = np.asarray(src, dtype=np.float64)
    dst = np.asarray(dst, dtype=np.float64)
    if src.shape != dst.shape or src.shape[0] < 3:
        raise ValueError("нужно >=3 пар точек одинаковой формы")

    src_mean = src.mean(axis=0)
    dst_mean = dst.mean(axis=0)
    src_c = src - src_mean
    dst_c = dst - dst_mean

    cov = dst_c.T @ src_c / src.shape[0]
    u, s, vt = np.linalg.svd(cov)

    d = np.ones(2)
    if np.linalg.det(u) * np.linalg.det(vt) < 0:
        d[-1] = -1.0

    rot = u @ np.diag(d) @ vt
    var_src = (src_c ** 2).sum() / src.shape[0]
    if var_src <= 0:
        raise ValueError("вырожденный набор точек")
    scale = float((s * d).sum() / var_src)
    t = dst_mean - scale * (rot @ src_mean)

    m = np.zeros((2, 3), dtype=np.float64)
    m[:, :2] = scale * rot
    m[:, 2] = t
    return m


def align(img: np.ndarray, kps: np.ndarray, size: int = 112) -> np.ndarray:
    """Выровнять кроп лица по 5 точкам. img — BGR, kps — (5,2)."""
    import cv2

    m = umeyama(np.asarray(kps, dtype=np.float64), template(size).astype(np.float64))
    out = cv2.warpAffine(
        img,
        m.astype(np.float32),
        (size, size),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_REPLICATE,
    )
    return out


def estimate_pose(kps: np.ndarray) -> tuple[float, float]:
    """Грубая оценка поворота головы по 5 точкам (градусы): (yaw, roll).

    yaw — насколько лицо отвёрнуто в сторону (по смещению носа относительно
    середины глаз), roll — наклон линии глаз.
    """
    kps = np.asarray(kps, dtype=np.float64)
    le, re, nose = kps[0], kps[1], kps[2]
    eye_mid = (le + re) / 2.0
    eye_dx = float(re[0] - le[0])
    eye_dy = float(re[1] - le[1])
    eye_dist = max(float(np.hypot(eye_dx, eye_dy)), 1e-6)

    roll = float(np.degrees(np.arctan2(eye_dy, eye_dx)))
    yaw = float(np.degrees(np.arctan2(float(nose[0] - eye_mid[0]), eye_dist)))
    return yaw, roll


# Каноническая 3D-модель лица в системе координат КАМЕРЫ (Y вниз, Z вперёд).
# Глаза выше носа → меньше Y. Если взять модель с Y вверх, solvePnP даёт
# ложный pitch ~-32° на фронтальном кадре, и лицо бракуется как «опущенное».
FACE_MODEL_3D = np.array(
    [
        [-30.0, -30.0, -30.0],   # левый глаз
        [30.0, -30.0, -30.0],    # правый глаз
        [0.0, 0.0, 0.0],         # нос
        [-25.0, 30.0, -30.0],    # левый угол рта
        [25.0, 30.0, -30.0],     # правый угол рта
    ],
    dtype=np.float64,
)


def estimate_head_pose(kps: np.ndarray, frame_size: tuple[int, int]) -> dict:
    """Углы головы через solvePnP — честные градусы, включая профиль.

    Эвристика «нос относительно середины глаз» сильно занижает угол: при реальном
    повороте на 45° она показывает ~20°, из-за чего лицо в профиль считалось
    «прямым» и браковалось по другим гейтам. PnP решает это по 3D-модели.

    frame_size = (ширина, высота) кадра. Возвращает yaw/pitch/roll в градусах.
    """
    import cv2

    kps = np.asarray(kps, dtype=np.float64).reshape(5, 2)
    w, h = frame_size
    # фокусное расстояние примерно равно ширине кадра — нормально для телефона
    focal = float(max(w, h))
    camera = np.array([[focal, 0, w / 2.0], [0, focal, h / 2.0], [0, 0, 1]], dtype=np.float64)
    dist = np.zeros((4, 1), dtype=np.float64)

    ok, rvec, tvec = False, None, None
    # ITERATIVE требует ≥6 точек, а у нас 5 → используем SQPNP (умеет 5),
    # с откатом на EPNP для старых сборок OpenCV
    flags = getattr(cv2, "SOLVEPNP_SQPNP", cv2.SOLVEPNP_EPNP)
    for flag in (flags, cv2.SOLVEPNP_EPNP):
        try:
            ok, rvec, tvec = cv2.solvePnP(FACE_MODEL_3D, kps, camera, dist, flags=flag)
        except cv2.error:
            ok = False
        if ok:
            break

    if not ok or rvec is None:
        yaw, roll = estimate_pose(kps)
        return {"yaw": yaw, "pitch": 0.0, "roll": roll, "method": "heuristic"}

    rot, _ = cv2.Rodrigues(rvec)

    # solvePnP имеет два решения. Иногда выбирается «перевёрнутое» (нос будто
    # смотрит от камеры) — тогда yaw выходит ~180° и фронтальный кадр бракуется
    # как «сильный поворот». Физически нос смотрит в камеру, поэтому берём то
    # решение, где forward[2] > 0.
    forward = rot @ np.array([0.0, 0.0, 1.0])
    if forward[2] < 0:
        flip = np.diag([-1.0, 1.0, -1.0]) @ rot
        if (flip @ np.array([0.0, 0.0, 1.0]))[2] > forward[2]:
            rot = flip
            forward = rot @ np.array([0.0, 0.0, 1.0])

    yaw = float(np.degrees(np.arctan2(forward[0], forward[2])))
    pitch = float(np.degrees(np.arcsin(max(-1.0, min(1.0, -forward[1])))))

    # roll берём из 2D-линии глаз: она не зависит от неоднозначности 3D-решения
    _, roll2d = estimate_pose(kps)
    roll = float(roll2d)

    return {"yaw": yaw, "pitch": pitch, "roll": roll, "method": "pnp"}
