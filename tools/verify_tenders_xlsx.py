#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка Excel: листы, шапки, что видно расчёт трудоёмкости."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
from openpyxl import load_workbook  # noqa: E402

P = Path(__file__).resolve().parent.parent / "docs-output" / "tenders8-norms-and-labor.xlsx"


def main() -> int:
    wb = load_workbook(P, data_only=True)
    print("файл:", P.name, f"({P.stat().st_size / 1024:.0f} КБ)")
    print("листы:", wb.sheetnames)
    for name in wb.sheetnames:
        ws = wb[name]
        print(f"\n=== {name} ({ws.max_row}×{ws.max_column}) ===")
        shown = 0
        for row in ws.iter_rows(min_row=1, max_row=min(ws.max_row, 60), values_only=True):
            vals = [str(v)[:38] for v in row if v not in (None, "")]
            if not vals:
                continue
            print("  | " + " | ".join(vals))
            shown += 1
            if shown >= 22:
                print("  ...")
                break
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
