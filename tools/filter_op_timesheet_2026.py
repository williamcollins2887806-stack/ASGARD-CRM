"""Вырезать из Табель.xlsx только отметки по ОП (огневые подогреватели)."""
from __future__ import annotations

from copy import copy
from pathlib import Path

import openpyxl

SRC = Path(r"C:\Users\Nikita-ASGARD\Downloads\Табель.xlsx")
DST = Path(r"C:\Users\Nikita-ASGARD\Downloads\Табель_ОП_огневые_подогреватели_2026.xlsx")
PROJECT_EXACT = "ремонт огн подогревателя Климакин/Трухин"


def cell_rgb(cell) -> str | None:
    if cell.fill and cell.fill.fgColor:
        return cell.fill.fgColor.rgb
    return None


def main() -> None:
    wb = openpyxl.load_workbook(SRC)
    month_sheets = []
    for sn in wb.sheetnames:
        low = sn.lower()
        if "2026" in low or sn in ("янв 2026", "февр 2026"):
            month_sheets.append(sn)
    order = {name: i for i, name in enumerate(wb.sheetnames)}
    month_sheets.sort(key=lambda s: order[s])

    out = openpyxl.Workbook()
    out.remove(out.active)
    summary: list[dict] = []

    for sn in month_sheets:
        ws = wb[sn]
        itogo = next(
            (r for r in range(1, ws.max_row + 1) if ws.cell(r, 32).value == "ИТОГО"),
            None,
        )
        target_rgb = None
        if itogo:
            r = itogo + 2
            while r <= ws.max_row:
                v = ws.cell(r, 1).value
                if (
                    v
                    and isinstance(v, str)
                    and v.strip() == PROJECT_EXACT
                ):
                    target_rgb = cell_rgb(ws.cell(r, 1))
                    break
                r += 1

        nws = out.create_sheet(sn)
        max_r, max_c = ws.max_row, ws.max_column

        for r in range(1, max_r + 1):
            for c in range(1, max_c + 1):
                sc = ws.cell(r, c)
                dc = nws.cell(r, c)
                dc.value = sc.value
                if sc.fill:
                    dc.fill = copy(sc.fill)
                if sc.font:
                    dc.font = copy(sc.font)
                if sc.border:
                    dc.border = copy(sc.border)
                if sc.number_format:
                    dc.number_format = sc.number_format

        cleared = 0
        kept_cells = 0
        kept_people: set[str] = set()
        points = 0.0

        if itogo and target_rgb:
            for r in range(2, itogo):
                name = ws.cell(r, 1).value
                row_kept = False
                for c in range(2, 32):
                    sc = ws.cell(r, c)
                    dc = nws.cell(r, c)
                    if sc.value is None:
                        dc.value = None
                        continue
                    if cell_rgb(sc) == target_rgb:
                        kept_cells += 1
                        row_kept = True
                        try:
                            points += float(sc.value)
                        except (TypeError, ValueError):
                            pass
                    else:
                        dc.value = None
                        cleared += 1

                if row_kept and name:
                    kept_people.add(str(name).strip())

                row_pts = 0.0
                for c in range(2, 32):
                    v = nws.cell(r, c).value
                    if isinstance(v, (int, float)):
                        row_pts += float(v)
                if nws.cell(r, 33).value is not None or row_pts:
                    nws.cell(r, 33).value = row_pts if row_pts else 0

                src_pts = ws.cell(r, 33).value
                src_sum = ws.cell(r, 34).value
                if (
                    row_pts
                    and isinstance(src_pts, (int, float))
                    and src_pts
                    and isinstance(src_sum, (int, float))
                ):
                    rate = float(src_sum) / float(src_pts)
                    nws.cell(r, 34).value = round(row_pts * rate, 2)
                elif row_pts:
                    nws.cell(r, 34).value = round(row_pts * 500, 2)
                else:
                    nws.cell(r, 34).value = 0

            total_sum = 0.0
            for r in range(2, itogo):
                s = nws.cell(r, 34).value
                if isinstance(s, (int, float)):
                    total_sum += float(s)
            nws.cell(itogo, 34).value = total_sum

            r = itogo + 2
            while r <= max_r:
                v = nws.cell(r, 1).value
                if v and isinstance(v, str) and v.strip() != PROJECT_EXACT:
                    for c in range(1, max_c + 1):
                        nws.cell(r, c).value = None
                r += 1

        summary.append(
            {
                "sheet": sn,
                "has_project": bool(target_rgb),
                "people": len(kept_people),
                "cells": kept_cells,
                "points": points,
                "cleared": cleared,
            }
        )

    info = out.create_sheet("_сводка", 0)
    info.append(["Проект (фильтр)", PROJECT_EXACT])
    info.append(["Источник", str(SRC)])
    info.append([])
    info.append(
        ["Лист", "Строка проекта", "Людей", "Ячеек дней", "Баллов", "Очищено ячеек"]
    )
    for s in summary:
        info.append(
            [
                s["sheet"],
                "да" if s["has_project"] else "нет",
                s["people"],
                s["cells"],
                s["points"],
                s["cleared"],
            ]
        )

    out.save(DST)
    print(f"Saved: {DST}")
    for s in summary:
        print(s)


if __name__ == "__main__":
    main()