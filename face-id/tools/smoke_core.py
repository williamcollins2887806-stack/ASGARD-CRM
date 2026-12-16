#!/usr/bin/env python3
"""Smoke-тест ядра на реальных фото.

    python tools/smoke_core.py --images a.jpg b.jpg

Без аргументов скачивает два публичных примера InsightFace (t1.jpg — группа лиц,
einstein.jpg — одиночное лицо) в tests/fixtures.
"""

from __future__ import annotations

import argparse
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

FIXTURES = ROOT / "tests" / "fixtures"
SOURCES = {
    "t1.jpg": "https://raw.githubusercontent.com/deepinsight/insightface/master/python-package/insightface/data/images/t1.jpg",
    "einstein.jpg": "https://raw.githubusercontent.com/ageitgey/face_recognition/master/examples/obama.jpg",
}


def ensure(url: str, path: Path) -> Path:
    if path.exists():
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    print(f"↓ {url}")
    with urllib.request.urlopen(url, timeout=60) as r, path.open("wb") as f:
        f.write(r.read())
    return path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--images", nargs="*", default=[])
    args = ap.parse_args()

    from core import FaceEngine, load_image, cosine, decide, best_per_employee, Candidate

    if args.images:
        paths = [Path(p) for p in args.images]
    else:
        paths = [ensure(u, FIXTURES / n) for n, u in SOURCES.items()]

    print("Загрузка моделей…")
    t0 = time.perf_counter()
    engine = FaceEngine()
    print(f"  модель {engine.model_id}, dim={engine.dim}, загрузка {(time.perf_counter() - t0):.2f} c")

    embs = []
    for p in paths:
        img = load_image(p)
        res = engine.analyze(img)
        print(f"\n{p.name}  {img.shape[1]}×{img.shape[0]}")
        print(f"  лица={res.faces_count} score={res.face.score if res.face else None} "
              f"qual={res.quality.ok} {res.quality.reasons}")
        print(f"  тики: {res.as_dict()['timings']}")
        if res.embedding is not None:
            embs.append((p.name, res.embedding))

    if len(embs) >= 2:
        (n1, e1), (n2, e2) = embs[0], embs[1]
        same = cosine(e1, e2)
        print(f"\ncos({n1}, {n2}) = {same:.4f}  (разные люди → ожидаем < 0.3)")

        # самосравнение: тот же эмбеддинг должен давать 1.0
        self_sim = cosine(e1, e1)
        print(f"cos({n1}, self) = {self_sim:.4f}")

        gallery = e1.reshape(1, -1)
        cands = best_per_employee(e2, gallery, ["emp-1"])
        d = decide(cands, threshold=0.42, margin=0.08)
        print(f"1:N на одном эталоне → {d.decision} ({d.reason})")

        ok_self = abs(self_sim - 1.0) < 1e-4
        ok_diff = same < 0.3
        print("\nИТОГ:", "PASS" if (ok_self and ok_diff) else "FAIL")
        return 0 if (ok_self and ok_diff) else 1

    print("\nНедостаточно эмбеддингов для сравнения")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
