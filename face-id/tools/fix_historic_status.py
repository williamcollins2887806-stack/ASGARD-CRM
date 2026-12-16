#!/usr/bin/env python3
"""Починка исторических ложных MISMATCH.

До исправления статуса событие 1:1, где личность совпала, но кадр не прошёл
контроль качества, записывалось как MISMATCH со score ~1.0. Такие записи
портят калибровку (считаются ложными срабатываниями). Правильный статус —
PENDING_VERIFICATION: нужен повторный кадр, а не разбор «не совпало».

    python tools/fix_historic_status.py           # показать
    python tools/fix_historic_status.py --apply   # исправить
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

NOTE = "Историческая запись: кадр не прошёл контроль качества, личность совпала."


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--threshold", type=float, default=0.42)
    args = ap.parse_args()

    from api import storage

    storage.init_db()
    with storage.connect() as conn:
        rows = conn.execute(
            "SELECT id, server_score, reason, server_time FROM events "
            "WHERE status='MISMATCH' AND server_score >= ? ORDER BY server_time",
            (args.threshold,),
        ).fetchall()

    if not rows:
        print("ложных записей нет")
        return 0

    for r in rows:
        print(f"  {r['id'][:8]} score={r['server_score']} {r['server_time']} {str(r['reason'])[:60]}")

    if not args.apply:
        print(f"\nнайдено {len(rows)}. Запусти с --apply, чтобы исправить статус.")
        return 0

    with storage.connect() as conn:
        n = 0
        for r in rows:
            reason = f"{NOTE} {r['reason'] or ''}".strip()
            conn.execute(
                "UPDATE events SET status='PENDING_VERIFICATION', reason=? WHERE id=?",
                (reason, r["id"]),
            )
            n += 1
    print(f"\nисправлено записей: {n}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
