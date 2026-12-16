# -*- coding: utf-8 -*-
"""Сверка табеля ОП (Excel, руб.) с CRM field_checkins/stages (руб.)."""
from __future__ import annotations

import csv
from collections import defaultdict
from pathlib import Path

import openpyxl

EXCEL = Path(r"C:\Users\Nikita-ASGARD\Downloads\Табель_ОП_огневые_подогреватели_2026.xlsx")
CHECKINS_CSV = Path(__file__).resolve().parents[1] / "tmp" / "crm_op_checkins_month.csv"
STAGES_CSV = Path(__file__).resolve().parents[1] / "tmp" / "crm_op_stages_month.csv"
OUT = Path(r"C:\Users\Nikita-ASGARD\Downloads\Сверка_ОП_табель_vs_CRM_2026.csv")

MONTHS = [
    ("2026-02", "февр 2026"),
    ("2026-03", "март 2026"),
    ("2026-04", "апрель 2026"),
    ("2026-05", "май 2026"),
    ("2026-06", "июнь 2026"),
    ("2026-07", "июль 2026"),
    ("2026-08", "август 2026"),
]


def excel_month_rub() -> dict[str, dict]:
    wb = openpyxl.load_workbook(EXCEL, data_only=True)
    out: dict[str, dict] = {}
    for ym, sheet in MONTHS:
        if sheet not in wb.sheetnames:
            continue
        ws = wb[sheet]
        itogo = next(
            (r for r in range(1, ws.max_row + 1) if ws.cell(r, 32).value == "ИТОГО"),
            None,
        )
        rub = 0.0
        cells = 0
        people: set[str] = set()
        for r in range(2, itogo or 2):
            v = ws.cell(r, 34).value
            if isinstance(v, (int, float)) and v > 0:
                rub += float(v)
            for c in range(2, 32):
                if ws.cell(r, c).value is not None:
                    cells += 1
                    n = ws.cell(r, 1).value
                    if n:
                        people.add(str(n).strip())
        out[ym] = {"rub": rub, "cells": cells, "people": len(people)}
    return out


def load_csv(path: Path) -> list[dict]:
    with path.open(encoding="utf-8") as f:
        return list(csv.DictReader(f))


def main() -> None:
    ex = excel_month_rub()
    checkins = load_csv(CHECKINS_CSV)
    stages = load_csv(STAGES_CSV)

    ci: dict[tuple[str, int], dict] = {}
    for row in checkins:
        key = (row["ym"], int(row["work_id"]))
        ci[key] = row

    st_rub: dict[tuple[str, int], float] = defaultdict(float)
    for row in stages:
        key = (row["ym"], int(row["work_id"]))
        st_rub[key] += float(row["rub_stages"])

    rows_out: list[list] = []
    header = [
        "month",
        "excel_rub",
        "excel_day_cells",
        "crm_354_checkins_rub",
        "crm_354_stages_rub",
        "crm_422_archive_rub",
        "crm_total_on_354_422",
        "delta_excel_minus_crm",
        "action",
    ]
    rows_out.append(header)

    for ym, _sheet in MONTHS:
        e = ex.get(ym, {"rub": 0, "cells": 0, "people": 0})
        r354 = float(ci.get((ym, 354), {}).get("rub_checkins") or 0)
        r422 = float(ci.get((ym, 422), {}).get("rub_checkins") or 0)
        s354 = st_rub.get((ym, 354), 0.0)
        s422 = st_rub.get((ym, 422), 0.0)
        crm = r354 + r422 + s354 + s422
        delta = e["rub"] - crm
        if ym < "2026-07":
            if r422 > 0 and r354 == 0:
                action = "перепривязать смены work_id 422 → 354"
            elif r422 > 0 and r354 > 0:
                action = "частично архив 422 + проверить 354"
            else:
                action = "проверить: нет архива 422"
        else:
            if r422 > 0:
                action = "дочистить остаток 422 → 354"
            elif crm < e["rub"] * 0.85:
                action = "добрать отметки в CRM (не хватает к табелю)"
            else:
                action = "354 ок / сверить детально"

        rows_out.append(
            [
                ym,
                round(e["rub"], 2),
                e["cells"],
                round(r354, 2),
                round(s354, 2),
                round(r422, 2),
                round(crm, 2),
                round(delta, 2),
                action,
            ]
        )

    with OUT.open("w", newline="", encoding="utf-8-sig") as f:
        csv.writer(f).writerows(rows_out)
    print(f"Wrote {OUT}")
    for line in rows_out:
        print("\t".join(str(x) for x in line))


if __name__ == "__main__":
    main()