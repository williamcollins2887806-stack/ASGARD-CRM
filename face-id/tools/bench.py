#!/usr/bin/env python3
"""Бенч ядра: p50/p95 по детекции, эмбеддингу и полному проходу.

    python tools/bench.py [--images a.jpg b.jpg] [--runs 5] [--json out.json]

Если фото не заданы — берёт фикстуры и режет лица (как в e2e).
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

FIXTURES = ROOT / "tests" / "fixtures"


def pct(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = min(len(s) - 1, max(0, int(round(p * (len(s) - 1)))))
    return round(s[idx], 1)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--images", nargs="*", default=[])
    ap.add_argument("--runs", type=int, default=5)
    ap.add_argument("--json", default="")
    args = ap.parse_args()

    from core import FaceEngine, load_image

    if args.images:
        paths = [Path(p) for p in args.images]
    else:
        from tools.smoke_core import SOURCES, ensure

        paths = [ensure(u, FIXTURES / n) for n, u in SOURCES.items()]

    engine = FaceEngine()
    print(f"модель {engine.model_id}, dim={engine.dim}, потоки={os.environ.get('FACE_ORT_THREADS', 2)}")
    print(f"кадров: {len(paths)}, прогонов на кадр: {args.runs}\n")

    per_image = []
    det_all, emb_all, total_all = [], [], []

    for p in paths:
        img = load_image(p)
        det, emb, tot = [], [], []
        # прогрев (первый прогон всегда медленнее из-за ленивой инициализации)
        engine.analyze(img, with_crop=False)
        for _ in range(args.runs):
            t0 = time.perf_counter()
            res = engine.analyze(img)
            total = (time.perf_counter() - t0) * 1000
            t = res.timings
            d = t.get("detect_ms", 0.0)
            e = t.get("embed_ms", 0.0)
            det.append(d)
            emb.append(e)
            tot.append(total)
        det_all += det
        emb_all += emb
        total_all += tot
        per_image.append(
            {
                "image": p.name,
                "size": f"{img.shape[1]}x{img.shape[0]}",
                "faces": res.faces_count,
                "detect_p50": pct(det, 0.5),
                "embed_p50": pct(emb, 0.5),
                "total_p50": pct(tot, 0.5),
            }
        )
        print(f"{p.name:18s} {img.shape[1]}x{img.shape[0]:<6} лиц={res.faces_count}  "
              f"детекция p50={pct(det, 0.5):7.1f} мс  эмбеддинг p50={pct(emb, 0.5):7.1f} мс  "
              f"итого p50={pct(tot, 0.5):7.1f} мс")

    report = {
        "model_id": engine.model_id,
        "dim": engine.dim,
        "ort_threads": int(os.environ.get("FACE_ORT_THREADS", 2)),
        "max_side": int(os.environ.get("FACE_MAX_SIDE", 1024)),
        "runs_per_image": args.runs,
        "images": per_image,
        "summary": {
            "detect_p50": pct(det_all, 0.5),
            "detect_p95": pct(det_all, 0.95),
            "embed_p50": pct(emb_all, 0.5),
            "embed_p95": pct(emb_all, 0.95),
            "total_p50": pct(total_all, 0.5),
            "total_p95": pct(total_all, 0.95),
            "samples": len(total_all),
        },
    }

    s = report["summary"]
    print(f"\nСВОДКА  детекция p50={s['detect_p50']} p95={s['detect_p95']}  "
          f"эмбеддинг p50={s['embed_p50']} p95={s['embed_p95']}  "
          f"итого p50={s['total_p50']} p95={s['total_p95']} мс")

    if args.json:
        out = Path(args.json)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"отчёт: {out}")

    gate = s["total_p50"] <= 900
    print(f"\nГЕЙТ p50 ≤ 900 мс: {'PASS' if gate else 'FAIL'} ({s['total_p50']} мс)")
    return 0 if gate else 1


if __name__ == "__main__":
    raise SystemExit(main())
