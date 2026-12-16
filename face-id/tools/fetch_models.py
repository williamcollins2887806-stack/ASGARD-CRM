#!/usr/bin/env python3
"""Скачивание ONNX-моделей face recognition.

    python tools/fetch_models.py            # buffalo_l (SCRFD-10G + ArcFace R50)
    python tools/fetch_models.py --check    # только проверить наличие

Веса InsightFace — некоммерческая лицензия, см. FACE-LICENSE.md.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODELS = Path(os.environ.get("FACE_MODELS_DIR", ROOT / "models"))

BUFFALO_L_URL = "https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip"
NEEDED = ["det_10g.onnx", "w600k_r50.onnx"]
# 106 точек лица — для маски на экране (губы, брови, контур). Необязательная:
# без неё работает старый режим «5 точек + овал».
OPTIONAL = ["2d106det.onnx"]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    print(f"↓ {url}")
    tmp = dest.with_suffix(dest.suffix + ".part")
    with urllib.request.urlopen(url, timeout=180) as resp, tmp.open("wb") as out:
        total = int(resp.headers.get("Content-Length") or 0)
        done = 0
        while True:
            chunk = resp.read(1 << 20)
            if not chunk:
                break
            out.write(chunk)
            done += len(chunk)
            if total:
                pct = done * 100 // total
                print(f"\r  {done // (1 << 20)} / {total // (1 << 20)} МБ ({pct}%)", end="")
    if total:
        print()
    tmp.replace(dest)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="только проверить наличие моделей")
    args = ap.parse_args()

    MODELS.mkdir(parents=True, exist_ok=True)

    present = [f for f in NEEDED if (MODELS / f).exists()]
    if args.check or len(present) == len(NEEDED):
        for f in NEEDED:
            p = MODELS / f
            if p.exists():
                print(f"OK   {f}  {p.stat().st_size / (1 << 20):.1f} МБ  sha256={sha256(p)[:16]}…")
            else:
                print(f"MISS {f}")
        for f in OPTIONAL:
            p = MODELS / f
            state = f"OK  " if p.exists() else "OPT "
            print(f"{state} {f}  {'%.1f МБ' % (p.stat().st_size / (1 << 20)) if p.exists() else 'не загружена (маска будет по 5 точкам)'}")
        return 0 if len(present) == len(NEEDED) else 2

    zip_path = MODELS / "buffalo_l.zip"
    if not zip_path.exists():
        download(BUFFALO_L_URL, zip_path)

    print(f"Распаковка {zip_path.name}")
    with zipfile.ZipFile(zip_path) as zf:
        names = zf.namelist()
        for f in NEEDED + OPTIONAL:
            match = [n for n in names if n.endswith(f)]
            if not match:
                if f in OPTIONAL:
                    print(f"нет в архиве (необязательно): {f}")
                    continue
                print(f"НЕТ в архиве: {f}. Содержимое: {names}", file=sys.stderr)
                return 1
            zf.extract(match[0], MODELS)
            extracted = MODELS / match[0]
            target = MODELS / f
            if extracted != target:
                extracted.replace(target)

    for f in NEEDED:
        p = MODELS / f
        print(f"✓ {f}  {p.stat().st_size / (1 << 20):.1f} МБ  sha256={sha256(p)}")
    for f in OPTIONAL:
        p = MODELS / f
        if p.exists():
            print(f"✓ {f}  {p.stat().st_size / (1 << 20):.1f} МБ  (106 точек лица)")

    print("\nГотово. Модели в", MODELS)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
