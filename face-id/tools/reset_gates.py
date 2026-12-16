#!/usr/bin/env python3
"""Сброс гейтов качества к дефолтам, рассчитанным на дешёвые камеры и 45°.

Старые значения (лицо 120px, резкость 100, яркость 45, yaw 30) браковали
нормальные кадры с бюджетных смартфонов и не пускали съёмку под 45°.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

GATES = {
    "min_face_px": "90",
    "min_sharpness": "45",
    "min_det_score": "0.45",
    "min_brightness": "25",
    "max_brightness": "240",
    "max_yaw": "60",
    "max_roll": "35",
    "max_pitch": "30",
}


def main() -> int:
    from api import storage
    from core.quality import QualityParams

    storage.init_db()
    storage.set_settings(GATES, actor="reset_gates")
    current = storage.get_settings()
    params = QualityParams.from_settings(current)
    print("гейты:", params.__dict__)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
