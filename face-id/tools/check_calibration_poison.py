#!/usr/bin/env python3
"""Проверка «отравления калибровки»: есть ли в журнале MISMATCH с высоким score.

Такие записи означают, что раньше событие совпавшей личности писалось как «не совпало»
(дефект до фикса). На реальных данных они должны отсутствовать.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    from api import storage

    storage.init_db()
    with storage.connect() as conn:
        total = conn.execute("SELECT COUNT(*) c FROM events WHERE status='MISMATCH'").fetchone()["c"]
        poisoned = conn.execute(
            "SELECT id, server_score, reason FROM events "
            "WHERE status='MISMATCH' AND server_score >= 0.42 ORDER BY server_time DESC LIMIT 10"
        ).fetchall()

    print(f"MISMATCH всего: {total}")
    print(f"с score >= 0.42 (ложные, отравляют калибровку): {len(poisoned)}")
    for r in poisoned:
        print(f"  {r['id'][:8]} score={r['server_score']} {str(r['reason'])[:70]}")

    return 0 if not poisoned else 1


if __name__ == "__main__":
    raise SystemExit(main())
