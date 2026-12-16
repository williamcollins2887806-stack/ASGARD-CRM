#!/usr/bin/env python3
"""Проверка оценки поворота головы: PnP против эвристики на синтетике.

Зачем: при повороте на 45° эвристика показывала ~15-20°, из-за чего профиль
считался «прямым лицом» и браковался по размеру/резкости. Тест фиксирует,
что PnP даёт углы, близкие к истинным.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def project(yaw_deg: float, pitch_deg: float = 0.0, roll_deg: float = 0.0):
    import cv2

    # та же модель, что в ядре (Y вниз, как в координатах камеры)
    model = np.array(
        [[-30.0, -30.0, -30.0], [30.0, -30.0, -30.0], [0.0, 0.0, 0.0],
         [-25.0, 30.0, -30.0], [25.0, 30.0, -30.0]],
        dtype=np.float64,
    )
    f, w, h = 800.0, 800, 1000
    cam = np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]], dtype=np.float64)
    rvec = np.array([[np.radians(pitch_deg)], [np.radians(yaw_deg)], [np.radians(roll_deg)]])
    pts, _ = cv2.projectPoints(model, rvec, np.array([[0.0], [0.0], [600.0]]), cam, None)
    return pts.reshape(-1, 2), (w, h)


def main() -> int:
    from core.align import estimate_head_pose, estimate_pose

    print(f"{'истина':>8} {'PnP yaw':>9} {'PnP pitch':>10} {'эвристика':>10} {'метод':>10}")
    fails = 0
    for deg in (0, 15, 30, 45, 60, -30, -45):
        kps, size = project(deg)
        pnp = estimate_head_pose(kps, size)
        heur, _ = estimate_pose(kps)
        err = abs(pnp["yaw"] - deg)
        mark = "" if err < 12 else "  <-- ошибка"
        if err >= 12:
            fails += 1
        print(f"{deg:8d} {pnp['yaw']:9.1f} {pnp['pitch']:10.1f} {heur:10.1f} {pnp['method']:>10}{mark}")

    # критично: 45 градусов должны быть видны, а не «прямое лицо»
    kps, size = project(45)
    yaw45 = estimate_head_pose(kps, size)["yaw"]
    print(f"\n45° → PnP {yaw45:.1f}°, эвристика {estimate_pose(kps)[0]:.1f}°")
    ok45 = abs(yaw45 - 45) < 12
    print("PASS: PnP видит 45°" if ok45 else "FAIL: PnP не видит 45°")
    return 0 if (fails == 0 and ok45) else 1


if __name__ == "__main__":
    raise SystemExit(main())
