#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Индекс паспортов: D:\\СРМ\\...\\Архив (рекурсивно, без распаковки zip/rar)."""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path

from index_passport_catalog_2018_2020 import cluster_groups, guess_name

ROOT = Path(r"D:\СРМ\Паспорта на оборудование\Архив")
OUT_JSON = Path(__file__).resolve().parents[1] / "tests" / "reports" / "PASSPORT-CATALOG-ARCHIVE.json"
OUT_MD = Path(__file__).resolve().parents[1] / "tests" / "reports" / "PASSPORT-CATALOG-ARCHIVE.md"


def collect_files() -> list[dict]:
    if not ROOT.is_dir():
        raise SystemExit(f"Нет папки: {ROOT}")

    rows: list[dict] = []
    for path in sorted(ROOT.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(ROOT)
        rel_parts = rel.parts
        ext = path.suffix.lower().lstrip(".") if path.suffix else ""
        guessed = guess_name(path.stem, rel_parts)
        rows.append(
            {
                "relative_path": rel.as_posix(),
                "filename": path.name,
                "ext": ext,
                "size_bytes": path.stat().st_size,
                "guessed_equipment_name": guessed,
            }
        )
    rows.sort(key=lambda x: x["relative_path"].lower())
    return rows


def write_md(files: list[dict], groups: list[dict], by_ext: dict[str, int], path: Path) -> None:
    archive_n = sum(1 for f in files if f["ext"] in {"zip", "rar"})
    top20 = sorted(((g["name"], g["file_count"]) for g in groups), key=lambda x: (-x[1], x[0].lower()))[
        :20
    ]

    lines = [
        "# Каталог паспортов оборудования (Архив)",
        "",
        f"Источник: `{ROOT}`",
        "",
        "## Сводка",
        "",
        "| Показатель | Значение |",
        "|------------|----------|",
        f"| Всего файлов | {len(files)} |",
        f"| Уникальных групп | {len(groups)} |",
        f"| zip/rar (только перечень) | {archive_n} |",
        "",
        "## По расширениям",
        "",
        "| ext | count |",
        "|-----|-------|",
    ]
    for ext, cnt in sorted(by_ext.items(), key=lambda x: (-x[1], x[0])):
        lines.append(f"| {ext or '(none)'} | {cnt} |")

    lines.extend(
        [
            "",
            "## Топ-20 групп по числу файлов",
            "",
            "| № | Название | Файлов |",
            "|---|----------|--------|",
        ]
    )
    for i, (name, cnt) in enumerate(top20, 1):
        safe = name.replace("|", "\\|")
        lines.append(f"| {i} | {safe} | {cnt} |")

    lines.extend(
        [
            "",
            f"Полный JSON: `{OUT_JSON}`",
            "",
        ]
    )
    path.write_text("\n".join(lines), encoding="utf-8")


def main() -> None:
    files = collect_files()
    groups = cluster_groups(files)
    by_ext = dict(Counter(f["ext"] or "" for f in files))
    archive_listed = [f["relative_path"] for f in files if f["ext"] in {"zip", "rar"}]

    payload = {
        "root": str(ROOT),
        "archive_containers_listed_not_extracted": archive_listed,
        "counts": {
            "files": len(files),
            "groups": len(groups),
            "by_ext": by_ext,
            "archive_containers": len(archive_listed),
        },
        "files": files,
        "groups": groups,
    }

    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    write_md(files, groups, by_ext, OUT_MD)

    print(
        json.dumps(
            {
                "files": len(files),
                "groups": len(groups),
                "archive_containers": len(archive_listed),
                "by_ext": by_ext,
                "json": str(OUT_JSON),
                "md": str(OUT_MD),
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()