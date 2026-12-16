#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Индекс паспортов оборудования 2021–2022 (локальный прогон, без деплоя)."""

from __future__ import annotations

import json
import re
import unicodedata
from collections import defaultdict
from pathlib import Path

ROOT = Path(r"D:\СРМ\Паспорта на оборудование")
REPORTS = Path(__file__).resolve().parents[1] / "tests" / "reports"

CATALOGS = {
    "2021-2022": {
        "years": ["2021", "2022"],
        "folders": {
            "4. Оборудование 2021": "2021",
            "5. Оборудование 2022": "2022",
        },
        "title": "2021–2022",
        "json": REPORTS / "PASSPORT-CATALOG-2021-2022.json",
        "md": REPORTS / "PASSPORT-CATALOG-2021-2022.md",
    },
    "2024": {
        "years": ["2024"],
        "folders": {
            "7. Оборудование 2024": "2024",
        },
        "title": "2024",
        "json": REPORTS / "PASSPORT-CATALOG-2024.json",
        "md": REPORTS / "PASSPORT-CATALOG-2024.md",
    },
    "2025-2026": {
        "years": ["2025", "2026"],
        "folders": {
            "8. Оборудование 2025": "2025",
            "9. Оборудование 2026": "2026",
        },
        "title": "2025–2026",
        "json": REPORTS / "PASSPORT-CATALOG-2025-2026.json",
        "md": REPORTS / "PASSPORT-CATALOG-2025-2026.md",
    },
}

DEFAULT_CATALOG = "2021-2022"

# Слова/фразы документооборота — убираем при угадывании названия оборудования
NOISE_PATTERNS = [
    r"паспорт(?:а|у|ом|е|ы)?",
    r"скан(?:ирование|а|ы)?",
    r"копия",
    r"копии",
    r"инв\.?",
    r"инвентар(?:ный|ная|ное|ные)?",
    r"сертификат(?:а|ом|ы)?",
    r"сертификац(?:ия|ии)",
    r"декларац(?:ия|ии)",
    r"соответствия",
    r"руководство",
    r"инструкция",
    r"тех\.?\s*информация",
    r"техническая\s+информация",
    r"качества",
    r"№\s*\d+",
    r"\(\s*\d{2}\.\d{4}\s*г?\.?\s*\)",
    r"\d{2}\.\d{4}\s*г?\.?",
    r"^газ-?р\s*",
    r"^документ\s*",
    r"^файл\s*",
    r"^img\s*\d*",
    r"^scan\s*\d*",
    r"^image\s*\d*",
    r"^page\s*\d*",
    r"^стр\.?\s*\d+",
    r"^лист\s*\d+",
]
NOISE_RE = re.compile("|".join(f"(?:{p})" for p in NOISE_PATTERNS), re.IGNORECASE | re.UNICODE)

PUNCT_RE = re.compile(r"[\s_\-–—./\\,;:+()«»\"'`]+", re.UNICODE)
MULTISPACE = re.compile(r"\s+")


def guess_equipment_name(stem: str) -> str:
    s = stem.strip()
    s = NOISE_RE.sub(" ", s)
    s = PUNCT_RE.sub(" ", s)
    s = MULTISPACE.sub(" ", s).strip()
    if not s:
        s = MULTISPACE.sub(" ", PUNCT_RE.sub(" ", stem)).strip()
    return s or stem.strip()


def normalize_model_key(name: str) -> str:
    """Ключ группировки: нижний регистр, без лишних пробелов и пунктуации."""
    s = unicodedata.normalize("NFKC", name)
    s = s.lower().replace("ё", "е")
    s = PUNCT_RE.sub(" ", s)
    s = MULTISPACE.sub(" ", s).strip()
    # убрать одиночные короткие служебные токены
    tokens = [t for t in s.split() if len(t) > 1 or re.match(r"[\dа-яa-z]", t, re.I)]
    return " ".join(tokens) if tokens else s


def collect_files(year_folders: dict[str, str]) -> list[dict]:
    rows: list[dict] = []
    for folder_name, year in year_folders.items():
        base = ROOT / folder_name
        if not base.is_dir():
            raise SystemExit(f"Нет папки: {base}")
        for path in sorted(base.rglob("*")):
            if not path.is_file():
                continue
            try:
                rel = path.relative_to(base)
            except ValueError:
                continue
            rel_posix = rel.as_posix()
            ext = path.suffix.lower().lstrip(".") if path.suffix else ""
            stem = path.stem
            guessed = guess_equipment_name(stem)
            norm = normalize_model_key(guessed)
            rows.append(
                {
                    "year_folder": year,
                    "relative_path": rel_posix,
                    "filename": path.name,
                    "ext": ext,
                    "size_bytes": path.stat().st_size,
                    "guessed_equipment_name": guessed,
                    "normalized_model": norm,
                }
            )
    return rows


def build_groups(files: list[dict]) -> list[dict]:
    by_key: dict[str, list[int]] = defaultdict(list)
    for i, f in enumerate(files):
        key = f["normalized_model"] or f["guessed_equipment_name"].lower()
        by_key[key].append(i)

    groups = []
    for key in sorted(by_key.keys(), key=lambda k: (k.lower(), k)):
        idxs = by_key[key]
        sample_names = sorted({files[i]["guessed_equipment_name"] for i in idxs})
        years = sorted({files[i]["year_folder"] for i in idxs})
        groups.append(
            {
                "normalized_model": key,
                "display_names": sample_names[:5],
                "file_count": len(idxs),
                "years": years,
                "file_indices": idxs,
            }
        )
    return groups


def files_for_export(files: list[dict]) -> list[dict]:
    return [
        {
            "year_folder": f["year_folder"],
            "relative_path": f["relative_path"],
            "filename": f["filename"],
            "ext": f["ext"],
            "size_bytes": f["size_bytes"],
            "guessed_equipment_name": f["guessed_equipment_name"],
            "normalized_model": f["normalized_model"],
        }
        for f in files
    ]


def write_md(files: list[dict], groups: list[dict], path: Path, *, title: str, years: list[str]) -> None:
    lines = [
        f"# Каталог паспортов оборудования ({title})",
        "",
        f"- Всего файлов: **{len(files)}**",
        f"- Групп по модели: **{len(groups)}**",
    ]
    for y in years:
        lines.append(f"- {y}: **{sum(1 for f in files if f['year_folder'] == y)}**")
    lines.extend(
        [
            "",
            "## Группы (нормализованная модель)",
            "",
            "| Модель | Файлов | Годы | Примеры названий |",
            "|--------|--------|------|------------------|",
        ]
    )
    for g in groups:
        names = "; ".join(g["display_names"][:3])
        if g["file_count"] > 3:
            names += f" (+{g['file_count'] - 3})"
        years = ", ".join(g["years"])
        model = g["normalized_model"].replace("|", "\\|")
        lines.append(f"| {model} | {g['file_count']} | {years} | {names} |")

    lines.extend(["", "## Файлы", ""])
    for f in files:
        lines.append(
            f"- **{f['year_folder']}** `{f['relative_path']}` — "
            f"{f['guessed_equipment_name']} ({f['size_bytes']} B)"
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def run_catalog(catalog_id: str) -> dict:
    if catalog_id not in CATALOGS:
        raise SystemExit(f"Неизвестный каталог: {catalog_id}. Доступно: {', '.join(CATALOGS)}")
    cfg = CATALOGS[catalog_id]
    years = cfg["years"]
    out_json: Path = cfg["json"]
    out_md: Path = cfg["md"]

    files = collect_files(cfg["folders"])
    groups = build_groups(files)
    payload = {
        "years": years,
        "files": files_for_export(files),
        "groups": [
            {
                "normalized_model": g["normalized_model"],
                "display_names": g["display_names"],
                "file_count": g["file_count"],
                "years": g["years"],
                "relative_paths": [files[i]["relative_path"] for i in g["file_indices"]],
                "year_folders": [files[i]["year_folder"] for i in g["file_indices"]],
            }
            for g in groups
        ],
    }
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    write_md(files, groups, out_md, title=cfg["title"], years=years)
    counts = {"files": len(files), "groups": len(groups), "json": str(out_json), "md": str(out_md)}
    for y in years:
        counts[y] = sum(1 for f in files if f["year_folder"] == y)
    return counts


def main() -> None:
    import argparse

    parser = argparse.ArgumentParser(description="Индекс паспортов оборудования (локально, без деплоя)")
    parser.add_argument(
        "--catalog",
        choices=sorted(CATALOGS.keys()),
        default=DEFAULT_CATALOG,
        help=f"набор папок (по умолчанию {DEFAULT_CATALOG})",
    )
    args = parser.parse_args()
    print(json.dumps(run_catalog(args.catalog), ensure_ascii=False))


if __name__ == "__main__":
    main()