#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Индекс паспортов оборудования 2023 (локальный прогон, без деплоя)."""

from __future__ import annotations

import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

# переиспользуем очистку имён из каталога 2021–2022
sys.path.insert(0, str(Path(__file__).resolve().parent))
from index_passport_catalog import (  # noqa: E402
    guess_equipment_name,
    normalize_model_key,
)

ROOT = Path(r"D:\СРМ\Паспорта на оборудование")
YEAR_DIR = "6. Оборудование 2023"
YEAR_LABEL = "2023"
OUT_JSON = (
    Path(__file__).resolve().parents[1]
    / "tests"
    / "reports"
    / "PASSPORT-CATALOG-2023.json"
)
OUT_MD = (
    Path(__file__).resolve().parents[1]
    / "tests"
    / "reports"
    / "PASSPORT-CATALOG-2023.md"
)

GENERIC_DOC = re.compile(
    r"^(?:акт\b|скан|копи|руководств|инструкц|"
    r"сертификат|декларац|договор|неразрушающ|"
    r"кп\b|ткп|размер|клапан\b|расходомер|"
    r"image|img|scan|page|лист\b|документ|файл|"
    r"письмо\b|протокол|заключен|опросн|"
    r"art41|smbdelete)",
    re.IGNORECASE | re.UNICODE,
)


def top_folder(rel_posix: str) -> str:
    return rel_posix.split("/", 1)[0]


def folder_model_name(rel_posix: str) -> str:
    return guess_equipment_name(top_folder(rel_posix))


def guess_with_folder(stem: str, equipment_folder: str, parent_folder: str) -> str:
    from_stem = guess_equipment_name(stem)
    norm_stem = normalize_model_key(from_stem)
    folder_guess = guess_equipment_name(equipment_folder)
    if GENERIC_DOC.search(norm_stem) or len(norm_stem) < 5:
        return folder_guess or from_stem
    if parent_folder and parent_folder != equipment_folder:
        parent_guess = guess_equipment_name(parent_folder)
        if GENERIC_DOC.search(norm_stem):
            return parent_guess or folder_guess or from_stem
    return from_stem or folder_guess or stem


def collect_files() -> list[dict]:
    base = ROOT / YEAR_DIR
    if not base.is_dir():
        raise SystemExit(f"Нет папки: {base}")
    rows: list[dict] = []
    for path in sorted(base.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(base)
        rel_posix = rel.as_posix()
        equipment_folder = rel.parts[0] if len(rel.parts) > 1 else ""
        parent = rel.parent.parts[-1] if rel.parent.parts else ""
        guessed = guess_with_folder(path.stem, equipment_folder, parent)
        if len(rel.parts) > 1:
            norm = normalize_model_key(folder_model_name(rel_posix))
        else:
            norm = normalize_model_key(guessed)
        ext = path.suffix.lower().lstrip(".") if path.suffix else ""
        rows.append(
            {
                "year_folder": YEAR_LABEL,
                "relative_path": rel_posix,
                "filename": path.name,
                "ext": ext,
                "size_bytes": path.stat().st_size,
                "guessed_equipment_name": guessed,
                "_norm": norm,
            }
        )
    return rows


def pick_group_name(files: list[dict], idxs: list[int]) -> str:
    folders = [top_folder(files[i]["relative_path"]) for i in idxs]
    folder = Counter(folders).most_common(1)[0][0]
    return guess_equipment_name(folder)


def build_groups(files: list[dict]) -> list[dict]:
    by_key: dict[str, list[int]] = defaultdict(list)
    for i, f in enumerate(files):
        key = f["_norm"] or top_folder(f["relative_path"]).lower()
        by_key[key].append(i)

    groups = []
    for key in sorted(by_key.keys(), key=lambda k: (k.lower(), k)):
        idxs = by_key[key]
        export_files = [
            {
                "year_folder": files[i]["year_folder"],
                "relative_path": files[i]["relative_path"],
                "filename": files[i]["filename"],
                "ext": files[i]["ext"],
                "size_bytes": files[i]["size_bytes"],
                "guessed_equipment_name": files[i]["guessed_equipment_name"],
            }
            for i in idxs
        ]
        groups.append(
            {
                "name": pick_group_name(files, idxs),
                "file_count": len(idxs),
                "files": export_files,
            }
        )
    return groups


def export_files(files: list[dict]) -> list[dict]:
    return [
        {
            "year_folder": f["year_folder"],
            "relative_path": f["relative_path"],
            "filename": f["filename"],
            "ext": f["ext"],
            "size_bytes": f["size_bytes"],
            "guessed_equipment_name": f["guessed_equipment_name"],
        }
        for f in files
    ]


def write_md(files: list[dict], groups: list[dict], path: Path) -> None:
    lines = [
        "# Каталог паспортов оборудования (2023)",
        "",
        f"- Всего файлов: **{len(files)}**",
        f"- Групп по модели: **{len(groups)}**",
        "",
        "## Группы",
        "",
        "| Модель | Файлов | Примеры путей |",
        "|--------|--------|---------------|",
    ]
    for g in groups:
        samples = "; ".join(f["relative_path"] for f in g["files"][:2])
        if g["file_count"] > 2:
            samples += f" (+{g['file_count'] - 2})"
        name = g["name"].replace("|", "\\|")
        lines.append(f"| {name} | {g['file_count']} | {samples} |")

    lines.extend(["", "## Файлы", ""])
    for f in files:
        lines.append(
            f"- `{f['relative_path']}` — {f['guessed_equipment_name']} "
            f"({f['size_bytes']} B, .{f['ext'] or '—'})"
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> None:
    files = collect_files()
    groups = build_groups(files)
    payload = {
        "years": [YEAR_LABEL],
        "files": export_files(files),
        "groups": groups,
    }
    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    write_md(files, groups, OUT_MD)
    print(
        json.dumps(
            {
                "files": len(files),
                "groups": len(groups),
                "json": str(OUT_JSON),
                "md": str(OUT_MD),
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()