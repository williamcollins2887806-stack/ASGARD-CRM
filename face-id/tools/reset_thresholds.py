#!/usr/bin/env python3
"""Вернуть порог и отрыв к значениям по умолчанию (0.42 / 0.08)."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    from api import storage

    storage.init_db()
    storage.set_settings({"threshold": "0.42", "margin": "0.08"}, actor="reset_thresholds")
    s = storage.get_settings()
    print(f"threshold={s['threshold']} margin={s['margin']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
