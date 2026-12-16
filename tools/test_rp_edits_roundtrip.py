#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Негативный контроль: правит Excel как РП и проверяет, что импортёр это видит.

Тест делает КОПИЮ файла, меняет в ней:
  • часы позиции (объём или норму) в #2181,
  • количество слесарей в бригаде,
  • ставку рабочего в параметрах,
  • пишет причину в «Почему так».
Затем гоняет import_rp_edits.build_plan и проверяет, что все три правки
пойманы и причина прочитана. Оригинал не трогается.
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
from openpyxl import load_workbook  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "docs-output" / "tenders8-formulas.xlsx"
TMP = ROOT / "docs-output" / "_test_rp_edits.xlsx"
SNAP = ROOT / "docs-output" / "tenders8-norms.json"

sys.path.insert(0, str(ROOT / "tools"))
import import_rp_edits as imp  # noqa: E402


def main() -> int:
    shutil.copy2(SRC, TMP)
    wb = load_workbook(TMP)
    ws = wb["2181"]

    # Находим блок работ
    start = imp.find_block(ws, "2. ВЕДОМОСТЬ РАБОТ")
    first_work = start + 2
    # Меняем норму в первой позиции: было 23.6 чел·ч на 1 компл → ставим 30
    old_norm = ws.cell(row=first_work, column=imp.C_NORM).value
    ws.cell(row=first_work, column=imp.C_NORM, value=old_norm * (30.0 / 23.6))
    ws.cell(row=first_work, column=imp.C_WHY,
            value="ТЕСТ: РП считает, что демонтаж ДУ200 сложнее — добавил часы")

    # Меняем состав: слесарей 4 → 6
    cstart = imp.find_block(ws, "3. БРИГАДА")
    crew_first = cstart + 2
    old_cnt = ws.cell(row=crew_first, column=imp.B_CNT).value
    ws.cell(row=crew_first, column=imp.B_CNT, value=6)
    ws.cell(row=crew_first, column=imp.B_WHY, value="ТЕСТ: нужно 6 слесарей на два фронта")

    # Меняем ставку
    pstart = imp.find_block(ws, "1. ПАРАМЕТРЫ")
    for rr in range(pstart + 2, pstart + 40):
        if imp.txt(ws.cell(row=rr, column=1).value) == "Ставка рабочего":
            ws.cell(row=rr, column=2, value=7000)
            break

    wb.save(TMP)

    prod = {}
    for d in json.loads(SNAP.read_text(encoding="utf-8")):
        prod[d.get("tid")] = d

    plan = imp.build_plan(TMP, prod)
    t = next((x for x in plan["tenders"] if x["tid"] == 2181), None)

    checks = []
    checks.append(("тендер 2181 попал в план", t is not None))
    if t:
        works = [w for w in t["works"] if not w.get("note_only")]
        crew = t["crew"]
        pe = t.get("param_edits") or {}
        checks.append(("правка часов поймана", len(works) == 1))
        checks.append(("причина часов прочитана",
                       works and "демонтаж ДУ200 сложнее" in works[0]["why"]))
        checks.append(("новые часы верные",
                       works and abs(works[0]["mh_new"] - 30.0) < 0.5))
        checks.append(("правка бригады поймана", len(crew) == 1))
        checks.append(("было 4 → стало 6",
                       crew and crew[0]["was_count"] == 4 and crew[0]["count"] == 6))
        checks.append(("правка ставки поймана", "rate_worker" in pe))
        checks.append(("ставка 6500 → 7000",
                       pe.get("rate_worker", {}).get("to") == 7000))

    print(f"тестовый файл: {TMP.name} (оригинал не тронут)\n")
    ok = 0
    for label, cond in checks:
        print(f"  {'PASS' if cond else 'FAIL'}  {label}")
        if cond:
            ok += 1
    print(f"\nИТОГ: {ok}/{len(checks)}")

    TMP.unlink(missing_ok=True)
    return 0 if ok == len(checks) else 1


if __name__ == "__main__":
    raise SystemExit(main())
