#!/usr/bin/env python3
"""Извлечение позиций оборудования из Оборудование Асгард-Сервис.xlsx (openpyxl)."""
from __future__ import annotations

import json
import re
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

import openpyxl

SOURCE = Path(r"D:\СРМ\Паспорта на оборудование\Оборудование Асгард-Сервис.xlsx")
OUT_JSON = Path(__file__).resolve().parents[1] / "tests" / "reports" / "PASSPORT-EXCEL-EQUIPMENT.json"
OUT_MD = Path(__file__).resolve().parents[1] / "tests" / "reports" / "PASSPORT-EXCEL-EQUIPMENT.md"

FACE_KIT_SHEET = "FACE KIT"
HEADER_ROW = 4
DATA_START_ROW = 5

# Семантика полей (колонки Face Kit)
COL_ID = "ID"
COL_NAME = "Наименование"
COL_SERIAL = "№"
COL_QR = "QR-код"


def json_value(v):
    if v is None:
        return None
    if isinstance(v, (datetime, date)):
        return v.isoformat()
    if isinstance(v, Decimal):
        return float(v)
    if isinstance(v, float) and v == int(v):
        return int(v)
    if isinstance(v, (int, float, str, bool)):
        return v
    return str(v)


def row_to_dict(ws, row_idx: int, headers: list) -> dict:
    out = {}
    for c, h in enumerate(headers, start=1):
        key = h if h else f"_col{c}"
        out[key] = json_value(ws.cell(row_idx, c).value)
    return out


def detect_headers(ws) -> tuple[list[str | None], int]:
    """Заголовки FACE KIT в строке 4; для прочих — эвристика по структуре листа."""
    if ws.title == "СВОД":
        row1 = [ws.cell(1, c).value for c in range(1, ws.max_column + 1)]
        if row1 and str(row1[0] or "").strip() == "Наименование":
            return row1, 1
    if ws.title == FACE_KIT_SHEET:
        headers = [ws.cell(HEADER_ROW, c).value for c in range(1, ws.max_column + 1)]
        while headers and headers[-1] is None:
            headers.pop()
        return headers, HEADER_ROW

    for r in range(1, min(30, ws.max_row + 1)):
        row = [ws.cell(r, c).value for c in range(1, ws.max_column + 1)]
        non_empty = [x for x in row if x is not None and str(x).strip()]
        if len(non_empty) >= 2:
            return row, r
    row = [ws.cell(1, c).value for c in range(1, ws.max_column + 1)]
    return row, 1


def trim_trailing_none(row: list) -> list:
    while row and row[-1] is None:
        row = row[:-1]
    return row


def extract_year_from_name(name: str | None) -> int | None:
    if not name:
        return None
    m = re.search(r"\b(19\d{2}|20\d{2})\b", str(name))
    return int(m.group(1)) if m else None


def main() -> None:
    wb = openpyxl.load_workbook(SOURCE, data_only=True)

    sheets_meta = []
    for name in wb.sheetnames:
        ws = wb[name]
        headers, header_row = detect_headers(ws)
        headers = trim_trailing_none(list(headers))
        sheets_meta.append(
            {
                "name": name,
                "max_row": ws.max_row,
                "max_column": ws.max_column,
                "header_row": header_row,
                "headers": [h if h is not None else "" for h in headers],
                "data_rows_estimate": max(0, ws.max_row - header_row),
            }
        )

    ws = wb[FACE_KIT_SHEET]
    headers = [ws.cell(HEADER_ROW, c).value for c in range(1, ws.max_column + 1)]
    headers = trim_trailing_none(headers)

    equipment = []
    for r in range(DATA_START_ROW, ws.max_row + 1):
        raw = row_to_dict(ws, r, headers)
        name = raw.get(COL_NAME)
        if name is None or (isinstance(name, str) and not name.strip()):
            continue

        face_id = raw.get(COL_ID)
        serial = raw.get(COL_SERIAL)
        if (serial is None or (isinstance(serial, str) and not str(serial).strip())) and raw.get(COL_QR):
            serial = raw.get(COL_QR)

        equipment.append(
            {
                "sheet": FACE_KIT_SHEET,
                "row": r,
                "название": json_value(name),
                "инв_номер": json_value(face_id),
                "серийник": json_value(serial),
                "год": extract_year_from_name(name if isinstance(name, str) else str(name)),
                "источник_инв_номера": "колонка ID (Face Kit), не бухгалтерский инв.номер ОС",
                "источник_серийника": f"колонка «{COL_SERIAL}» (при пустом — «{COL_QR}»)",
                "колонки": raw,
            }
        )

    wb.close()

    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(equipment, ensure_ascii=False, indent=2), encoding="utf-8")

    md_lines = [
        "# Паспорта оборудования — сводка Excel",
        "",
        f"**Файл:** `{SOURCE}`",
        f"**Позиций (лист FACE KIT):** {len(equipment)}",
        "",
        "## Листы",
        "",
        "| Лист | Строк (max_row) | Колонок | Строка заголовков |",
        "|------|-----------------|---------|-------------------|",
    ]
    for s in sheets_meta:
        md_lines.append(
            f"| {s['name']} | {s['max_row']} | {s['max_column']} | {s['header_row']} |"
        )

    md_lines.extend(
        [
            "",
            "## Заголовки по листам",
            "",
        ]
    )
    for s in sheets_meta:
        hdr = ", ".join(f"«{h}»" if h else "—" for h in s["headers"][:20])
        if len(s["headers"]) > 20:
            hdr += f", … (+{len(s['headers']) - 20})"
        md_lines.append(f"### {s['name']}")
        md_lines.append("")
        md_lines.append(hdr or "_пусто_")
        md_lines.append("")

    md_lines.extend(
        [
            "## Позиции оборудования (FACE KIT)",
            "",
            "Основной реестр — лист **FACE KIT** (отчёт Face Kit «Отчёт по позициям»).",
            "",
            f"| Поле | Колонка в Excel |",
            f"|------|-----------------|",
            f"| Название | {COL_NAME} |",
            f"| Инв. номер (ID учёта Face Kit) | {COL_ID} |",
            f"| Серийник / бирка | {COL_SERIAL} (дубль в {COL_QR}) |",
            f"| Год выпуска | **нет колонки** |",
            "",
            f"Полный массив: `{OUT_JSON.name}` ({len(equipment)} записей).",
            "",
            "### Все колонки FACE KIT",
            "",
            ", ".join(f"«{h}»" if h else "—" for h in headers),
            "",
        ]
    )

    # краткая выборка
    md_lines.append("### Примеры (первые 5)")
    md_lines.append("")
    md_lines.append("| № | Название | ID | Серийник |")
    md_lines.append("|---|----------|-----|----------|")
    for i, e in enumerate(equipment[:5], 1):
        title = str(e["название"])[:60].replace("|", "/")
        md_lines.append(
            f"| {i} | {title} | {e['инв_номер']} | {e['серийник']} |"
        )

    OUT_MD.write_text("\n".join(md_lines), encoding="utf-8")

    print(f"positions: {len(equipment)}")
    face_hdr = [h if h else "" for h in headers]
    print(f"columns: {face_hdr}")
    print(f"wrote {OUT_JSON}")
    print(f"wrote {OUT_MD}")


if __name__ == "__main__":
    main()