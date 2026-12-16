#!/usr/bin/env python3
"""Диагностика solvePnP: почему падает и какой флаг работает."""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    import cv2

    model = np.array(
        [[-30.0, 30.0, -30.0], [30.0, 30.0, -30.0], [0.0, 0.0, 0.0],
         [-25.0, -30.0, -30.0], [25.0, -30.0, -30.0]],
        dtype=np.float64,
    )
    f, w, h = 800.0, 800, 1000
    cam = np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]], dtype=np.float64)
    dist = np.zeros((4, 1), dtype=np.float64)

    rvec = np.array([[0.0], [np.radians(45.0)], [0.0]])
    pts, _ = cv2.projectPoints(model, rvec, np.array([[0.0], [0.0], [600.0]]), cam, None)
    kps = pts.reshape(-1, 2)

    print("cv2", cv2.__version__)
    fl = {
        "ITERATIVE": cv2.SOLVEPNP_ITERATIVE,
        "EPNP": cv2.SOLVEPNP_EPNP,
        "SQPNP": getattr(cv2, "SOLVEPNP_SQPNP", None),
        "IPPE": cv2.SOLVEPNP_IPPE,
        "AP3P": cv2.SOLVEPNP_AP3P,
    }
    for name, flag in fl.items():
        if flag is None:
            continue
        try:
            ok, r, t = cv2.solvePnP(model, kps, cam, dist, flags=flag)
            if not ok:
                print(f"{name:10s} -> ok=False")
                continue
            rot, _ = cv2.Rodrigues(r)
            sy = float(np.sqrt(rot[0, 0] ** 2 + rot[1, 0] ** 2))
            yaw = float(np.degrees(np.arctan2(rot[1, 0], rot[0, 0])))
            pitch = float(np.degrees(np.arctan2(-rot[2, 0], sy))) if sy > 1e-6 else 0.0
            print(f"{name:10s} -> ok=True yaw={yaw:7.1f} pitch={pitch:6.1f} tz={t[2][0]:8.1f}")
        except Exception as exc:  # noqa: BLE001
            print(f"{name:10s} -> {type(exc).__name__}: {exc}")

    print("\n--- с начальным приближением (useExtrinsicGuess)")
    try:
        ok, r, t = cv2.solvePnP(
            model, kps, cam, dist,
            rvec=np.zeros((3, 1)), tvec=np.array([[0.0], [0.0], [600.0]]),
            useExtrinsicGuess=True, flags=cv2.SOLVEPNP_ITERATIVE,
        )
        rot, _ = cv2.Rodrigues(r)
        yaw = float(np.degrees(np.arctan2(rot[1, 0], rot[0, 0])))
        print(f"IT+guess   -> ok={ok} yaw={yaw:7.1f}")
    except Exception as exc:  # noqa: BLE001
        print("IT+guess   ->", type(exc).__name__, exc)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
