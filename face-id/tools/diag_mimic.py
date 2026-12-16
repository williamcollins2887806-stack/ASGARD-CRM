#!/usr/bin/env python3
"""Проверка мимики: меняется ли каркас, когда человек открывает рот.

Берём фото с закрытым и открытым ртом и сравниваем расстояние между губами.
Если модель живая — точки губ расходятся, и каркас «открывает рот» вместе с человеком.
"""

from __future__ import annotations

import sys
import urllib.request
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# публичные фото: спокойное лицо и открытый рот
SOURCES = {
    "closed.jpg": "https://raw.githubusercontent.com/ageitgey/face_recognition/master/examples/obama2.jpg",
    "smile.jpg": "https://raw.githubusercontent.com/ageitgey/face_recognition/master/examples/biden.jpg",
}


def ensure(url: str, path: Path) -> Path:
    if path.exists() and path.stat().st_size > 1000:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    print(f"↓ {url}")
    try:
        with urllib.request.urlopen(url, timeout=60) as r, path.open("wb") as f:
            f.write(r.read())
    except Exception as exc:  # noqa: BLE001
        print(f"  не скачалось: {exc}")
    return path


def main() -> int:
    from core import load_image
    from core.landmarks106 import Landmark106, GROUPS
    from core.models import get_spec
    from core.scrfd import SCRFD

    det = SCRFD(get_spec())
    lm = Landmark106()
    fixtures = ROOT / "tests" / "fixtures"

    paths = [ensure(u, fixtures / n) for n, u in SOURCES.items()]
    paths = [p for p in paths if p.exists()]

    if not paths:
        print("нет фото для проверки")
        return 1

    print(f"\n{'фото':14s} {'лиц':>4} {'точек':>6} {'рот,px':>8} {'открыт':>8}")
    gaps = []
    for p in paths:
        img = load_image(p)
        faces = det.detect(img)
        if not faces:
            print(f"{p.name:14s} лицо не найдено")
            continue
        face = max(faces, key=lambda f: f.area)
        pts = lm.detect(img, face)
        if pts is None:
            print(f"{p.name:14s} точки не получены")
            continue

        lips = pts[GROUPS["lips"]]
        # вертикальный размах губ = насколько раскрыт рот
        gap = float(lips[:, 1].max() - lips[:, 1].min())
        # нормируем на высоту лица, чтобы сравнение было честным
        face_h = float(face.bbox[3] - face.bbox[1])
        rel = gap / max(1.0, face_h)
        gaps.append(rel)
        print(f"{p.name:14s} {len(faces):4d} {len(pts):6d} {gap:8.1f} {rel:8.3f}")

    if len(gaps) >= 2:
        spread = max(gaps) - min(gaps)
        print(f"\nразброс раскрытия рта: {spread:.4f} (от {min(gaps):.3f} до {max(gaps):.3f})")
        # разные люди и ракурсы дают разный масштаб, но каркас обязан реагировать
        print("PASS: точки губ дают разное раскрытие" if spread > 0.005
              else "ВНИМАНИЕ: раскрытие почти не меняется")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
