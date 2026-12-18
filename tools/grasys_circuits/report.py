# -*- coding: utf-8 -*-
"""Запись JSON + Excel отчётов."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, PatternFill, Border, Side

from .config import OUT_DIR


def _style_header(ws, row=1):
    fill = PatternFill("solid", fgColor="1F4E79")
    font = Font(bold=True, color="FFFFFF", name="Calibri", size=11)
    for cell in ws[row]:
        cell.fill = fill
        cell.font = font
        cell.alignment = Alignment(wrap_text=True, vertical="center")


def _autosize(ws, max_w=42):
    for col in ws.columns:
        letter = col[0].column_letter
        width = 10
        for cell in col:
            if cell.value is not None:
                width = max(width, min(max_w, len(str(cell.value)) + 2))
        ws.column_dimensions[letter].width = width


def write_json(graph: dict[str, Any], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(graph, ensure_ascii=False, indent=2), encoding="utf-8")


def write_workbook(
    out_path: Path,
    *,
    match_rows: list[dict],
    circuits: list[dict],
    merged: list[dict],
    jumpers: list[dict],
    flanges: list[dict],
    summary: dict,
) -> Path:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    wb = Workbook()

    # Сводка
    ws = wb.active
    ws.title = "Сводка"
    ws["A1"] = "Грасис — контуры обезжиривания (сверка + объединения + фланцы)"
    ws["A1"].font = Font(bold=True, size=14, name="Calibri")
    r = 3
    for k, v in summary.items():
        ws.cell(r, 1, k)
        ws.cell(r, 2, v if not isinstance(v, (dict, list)) else json.dumps(v, ensure_ascii=False))
        r += 1
    ws.cell(r + 1, 1, "NWD на этой машине без Manage не читается. Положите CSV выгрузки в 04_Контуры_3D/nwd_items.csv и перезапустите match.")
    _autosize(ws)

    def sheet(name: str, rows: list[dict], cols: list[tuple[str, str]]):
        w = wb.create_sheet(name)
        for i, (_, title) in enumerate(cols, 1):
            w.cell(1, i, title)
        _style_header(w)
        for ri, row in enumerate(rows, 2):
            for ci, (key, _) in enumerate(cols, 1):
                val = row.get(key)
                if isinstance(val, float):
                    val = round(val, 3)
                if isinstance(val, list):
                    val = ", ".join(str(x) for x in val)
                w.cell(ri, ci, val)
        _autosize(w)
        w.auto_filter.ref = w.dimensions
        w.freeze_panes = "A2"

    sheet(
        "Сверка",
        match_rows,
        [
            ("tag", "Тег"),
            ("full", "Обозначение"),
            ("kind", "GO/LO"),
            ("dn", "DN"),
            ("zone", "Зона"),
            ("iso_ok", "Изо"),
            ("L_m_iso", "L изо, м"),
            ("S_m2_iso", "S, м²"),
            ("V_l_iso", "V, л"),
            ("L_m_3d", "L 3D, м"),
            ("status", "Статус"),
            ("dL_m", "ΔL, м"),
            ("dL_pct", "ΔL, %"),
            ("note", "Примечание"),
        ],
    )
    sheet(
        "Контуры_база",
        circuits,
        [
            ("id", "ID"),
            ("kind", "Вид"),
            ("zone", "Зона"),
            ("class", "Класс"),
            ("tags", "Линии"),
            ("dns", "DN"),
            ("L_m", "L, м"),
            ("S_m2", "S, м²"),
            ("V_l", "V, л"),
            ("method", "Метод"),
            ("source", "Источник"),
        ],
    )
    sheet(
        "Контуры_объединённые",
        merged,
        [
            ("id", "ID"),
            ("base_circuits", "Базовые"),
            ("tags", "Линии"),
            ("kind", "Вид"),
            ("zones", "Зоны"),
            ("dns", "DN"),
            ("L_m", "L, м"),
            ("S_m2", "S, м²"),
            ("V_l", "V, л"),
            ("jumper_count", "Перемычек"),
            ("jumper_m_est", "Перемычки, м"),
            ("path_m_est", "Путь, м"),
            ("method", "Метод"),
            ("needs_3d_gap", "Нужен 3D gap"),
            ("note", "Примечание"),
        ],
    )
    sheet(
        "Перемычки",
        jumpers,
        [
            ("from_circuit", "От контура"),
            ("to_circuit", "К контуру"),
            ("from_tags", "От линий"),
            ("to_tags", "К линиям"),
            ("gap_m", "Gap, м"),
            ("needs_3d_gap", "Нужен 3D"),
            ("status", "Статус"),
            ("note", "Примечание"),
        ],
    )
    sheet(
        "Фланцы_подключения",
        flanges,
        [
            ("merged_id", "Контур"),
            ("role", "Точка"),
            ("line_tag", "Линия"),
            ("line_full", "Обозначение"),
            ("dn", "DN"),
            ("tip", "Труба"),
            ("end_type", "Торец"),
            ("flange", "Фланец"),
            ("bolts", "Крепёж"),
            ("need_flange_to_barb", "Нужен фланец→ёлка"),
            ("barb", "Ёлка / переход"),
            ("hose_dn", "Шланг DN"),
            ("method", "Метод"),
            ("status", "Статус"),
            ("note", "Примечание"),
        ],
    )

    wb.save(out_path)
    return out_path


def default_out_dir() -> Path:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    return OUT_DIR
