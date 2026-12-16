#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Печать листа #2181 как таблицы — проверить глазами, что читается."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
from openpyxl import load_workbook  # noqa: E402


def main() -> int:
    p = Path(__file__).resolve().parent.parent / "docs-output" / "tenders8-formulas.xlsx"
    wb = load_workbook(p)
    ws = wb["2181"]
    print(f"лист 2181: {ws.max_row} строк × {ws.max_column} колонок\n")
    for row in ws.iter_rows(min_row=1, max_row=ws.max_row, max_col=9):
        vals = []
        for c in row:
            v = c.value
            if v is None:
                vals.append("")
                continue
            if isinstance(v, str) and v.startswith("="):
                vals.append("⟨" + v[:26] + "⟩")
            elif isinstance(v, float):
                vals.append(f"{v:,.2f}".rstrip("0").rstrip("."))
            else:
                vals.append(str(v)[:40])
        if any(x for x in vals):
            print(" | ".join(f"{x:<26}" for x in vals).rstrip())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
