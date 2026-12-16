#!/usr/bin/env python3
"""Очистка тестовых данных стенда: сотрудники «Тестовый …» и образцы источника e2e."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--yes", action="store_true")
    ap.add_argument("--prefix", default="Тестовый")
    ap.add_argument("--source", default="e2e")
    args = ap.parse_args()

    from api import storage

    storage.init_db()

    with storage.connect() as conn:
        emps = conn.execute(
            "SELECT id, full_name FROM employees WHERE full_name LIKE ? AND deleted_at IS NULL",
            (args.prefix + "%",),
        ).fetchall()
        samples = conn.execute("SELECT id FROM samples WHERE source=?", (args.source,)).fetchall()

    if not args.yes:
        print(f"сотрудников: {len(emps)}, образцов источника '{args.source}': {len(samples)}")
        print("запусти с --yes, чтобы удалить")
        return 0

    for e in emps:
        storage.delete_employee(e["id"], "reset_test_data")
        print(f"удалён сотрудник {e['full_name']}")
    for s in samples:
        storage.delete_sample(s["id"])
    if samples:
        print(f"удалено образцов: {len(samples)}")

    print("\nsamples:", storage.sample_counts())
    print("stats:", storage.stats())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
