# -*- coding: utf-8 -*-
"""Готовит 10 копий калькулятора с разными вводами для живого пересчёта MCP/Excel."""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from verify_weld_calculator import CASES, expect  # noqa: E402

from openpyxl import load_workbook

SRC = Path(r"C:\Users\Nikita-ASGARD\Desktop\Калькулятор_сварки_ASGARD.xlsx")
OUT_DIR = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\weld_cases")
OUT_DIR.mkdir(parents=True, exist_ok=True)

manifest = []
for c in CASES:
    dst = OUT_DIR / f"case_{c['id']:02d}.xlsx"
    shutil.copy2(SRC, dst)
    wb = load_workbook(dst)
    for ws in wb.worksheets:
        ws.protection.sheet = False
    ws = wb["1. Ввод"]
    ws["C5"] = c["obj"]
    ws["C6"] = c["mat"]
    ws["C7"] = c["pos"]
    ws["C8"] = c["acc"]
    ws["C11"] = c["unit"]
    ws["C12"] = c["qty"]
    ws["C13"] = c["dn"] or 0
    ws["C19"] = c["method"]
    ws["C22"] = c["mode"]
    ws["C23"] = c["deadline"] if c["deadline"] else None
    ws["C24"] = f"Тест {c['id']}"
    wb.save(dst)
    wb.close()
    e = expect(c)
    manifest.append({"id": c["id"], "path": str(dst), "name": c["name"], "expected": e})
    print(f"case {c['id']:02d} -> {dst.name}")

man = OUT_DIR / "manifest.json"
man.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
print("manifest", man)
