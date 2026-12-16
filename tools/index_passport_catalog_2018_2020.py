#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""One-off index: equipment passports 2018-2020 from D:\\СРМ\\Паспорта на оборудование."""
from __future__ import annotations

import json
import re
import unicodedata
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path

ROOT = Path(r"D:\СРМ\Паспорта на оборудование")
YEAR_DIRS = {
    "2018": ROOT / "1. Оборудование 2018",
    "2019": ROOT / "2. Оборудование 2019",
    "2020": ROOT / "3. Оборудование 2020",
}
EXTS = {".pdf", ".jpg", ".jpeg", ".doc", ".docx", ".heic", ".png", ".zip", ".rar"}
OUT_JSON = Path(__file__).resolve().parents[1] / "tests" / "reports" / "PASSPORT-CATALOG-2018-2020.json"
OUT_MD = Path(__file__).resolve().parents[1] / "tests" / "reports" / "PASSPORT-CATALOG-2018-2020.md"

STRIP_PREFIXES = [
    r"руководство\s+по\s+эксплуатации\.?",
    r"руководство\s+по\s+экс\.?",
    r"инструкция\s+по\s+эксплуатации\.?",
    r"паспорт\s+изделия",
    r"паспорт(?:а|ов)?(?:\s+и)?(?:\s+на)?",
    r"сертификат(?:ы|ов)?(?:\s+(?:качества|соответствия|на))?",
    r"гарантийные\s+талоны",
    r"гарантийный\s+талон",
    r"гарталон",
    r"св-во\s+о\s+поверке",
    r"инструкция\.?",
    r"поверка",
    r"р\s*э[_\s\-]",
]

GENERIC_STEMS = re.compile(
    r"^(?:\d{1,3}|img[_\-\d]+|dsc[_\-\d]+|whatsapp\s+image.*|"
    r"фото|photo|scan|скан|тн|вкладыш|сертификаты?|инструкция(?:\s+по\s+эксплуатации)?(?:\s*\d+)?)$",
    re.I,
)

DATE_FOLDER = re.compile(r"^\d{4}[-\._]\d{2}[-\._]\d{2}", re.I)

DATE_PATTERNS = [
    re.compile(r"\d{4}[_\-\.]\d{2}[_\-\.]\d{2}.*", re.I),
    re.compile(r"\d{1,2}\.\d{1,2}\.\d{2,4}"),
    re.compile(r"\b\d{2}\.\d{4}\b"),
    re.compile(r"\b20\d{2}\b"),
    re.compile(r"^\d{4}\.\d{2}\.\d{2}_\s*"),
]

INV_PATTERNS = [
    re.compile(r"инв\.?\s*№?\s*[\d\-/]+", re.I),
    re.compile(r"\b№\s*[\d\-/]{3,}\b", re.I),
    re.compile(r"_\s*\d{4,}\s*$"),
]


def strip_accents_keep_cyrillic(s: str) -> str:
    return s


def _strip_prefixes_iter(s: str) -> str:
    low = s.lower()
    changed = True
    while changed:
        changed = False
        for pref in STRIP_PREFIXES:
            m = re.match(r"^" + pref + r"[\s\.\,:;\-_]*", low, flags=re.I)
            if m:
                low = low[m.end() :].lstrip()
                changed = True
                break
    return low


def clean_stem(stem: str) -> str:
    s = stem.strip()
    s = re.sub(r"[_]+", " ", s)
    for pat in DATE_PATTERNS:
        s = pat.sub(" ", s)
    for pat in INV_PATTERNS:
        s = pat.sub(" ", s)
    s = _strip_prefixes_iter(s)
    s = re.sub(r"[\(\)\[\]\{\}«»\"'']+", " ", s)
    s = re.sub(r"\s+", " ", s).strip(" .,-;:")
    if len(s) < 2:
        return stem.strip()
    return s


def _folder_context(rel_parts: tuple[str, ...]) -> str | None:
    for part in reversed(rel_parts[:-1]):
        part_clean = clean_stem(part)
        if not part_clean or GENERIC_STEMS.match(part_clean):
            continue
        if DATE_FOLDER.match(part_clean):
            continue
        return part_clean
    return None


def guess_name(stem: str, rel_parts: tuple[str, ...]) -> str:
    cleaned = clean_stem(stem)
    stem_generic = bool(GENERIC_STEMS.match(stem) or GENERIC_STEMS.match(cleaned))
    ctx = _folder_context(rel_parts)
    if stem_generic or DATE_FOLDER.match(cleaned or ""):
        if ctx:
            if cleaned and len(cleaned) > 2 and not stem_generic and not GENERIC_STEMS.match(cleaned):
                return f"{ctx} — {cleaned}"
            return ctx
    if ctx and cleaned in ("", stem.strip().lower()) and stem_generic:
        return ctx
    return cleaned or stem.strip()


def normalize_group_key(name: str) -> str:
    s = name.lower()
    s = re.sub(r"[^\wа-яё0-9]+", " ", s, flags=re.I)
    s = re.sub(r"\s+", " ", s).strip()
    # drop very common noise tokens
    drop = {"паспорт", "сертификат", "инструкция", "jpg", "pdf"}
    tokens = [t for t in s.split() if t not in drop and len(t) > 1]
    return " ".join(tokens) if tokens else s


def similarity(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    return SequenceMatcher(None, a, b).ratio()


def cluster_groups(entries: list[dict]) -> list[dict]:
    """Group by normalized key + merge close clusters."""
    buckets: dict[str, list[dict]] = defaultdict(list)
    for e in entries:
        key = normalize_group_key(e["guessed_equipment_name"])
        buckets[key].append(e)

    keys = list(buckets.keys())
    parent = {k: k for k in keys}

    def find(k: str) -> str:
        while parent[k] != k:
            parent[k] = parent[parent[k]]
            k = parent[k]
        return k

    def union(a: str, b: str) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    sorted_keys = sorted(keys, key=len)
    # merge obvious serial variants (e.g. альтаир h2s ####)
    serial_tail = re.compile(r"\s+\d{3,5}\s*$")

    def base_key(k: str) -> str:
        return serial_tail.sub("", k).strip()

    base_map: dict[str, list[str]] = defaultdict(list)
    for k in keys:
        base_map[base_key(k)].append(k)
    for _base, ks in base_map.items():
        if len(ks) > 1 and len(_base) >= 6:
            for kb in ks[1:]:
                union(ks[0], kb)

    for i, ka in enumerate(sorted_keys):
        for kb in sorted_keys[i + 1 :]:
            if similarity(ka, kb) >= 0.82:
                union(ka, kb)
            elif ka in kb or kb in ka:
                shorter, longer = (ka, kb) if len(ka) < len(kb) else (kb, ka)
                if len(shorter) >= 4 and similarity(shorter, longer) >= 0.65:
                    union(ka, kb)

    merged: dict[str, list[dict]] = defaultdict(list)
    for k in keys:
        merged[find(k)].extend(buckets[k])

    groups = []
    for _, items in merged.items():
        names = [e["guessed_equipment_name"] for e in items]
        canonical = max(set(names), key=lambda n: (names.count(n), len(n)))
        rels = sorted({e["relative_path"] for e in items})
        groups.append(
            {
                "name": canonical,
                "file_count": len(rels),
                "files": rels,
            }
        )
    groups.sort(key=lambda g: (-g["file_count"], g["name"].lower()))
    return groups


def main() -> None:
    files_out: list[dict] = []
    for year, base in YEAR_DIRS.items():
        if not base.is_dir():
            raise SystemExit(f"Missing folder: {base}")
        for path in base.rglob("*"):
            if not path.is_file():
                continue
            ext = path.suffix.lower()
            if ext not in EXTS:
                continue
            rel = path.relative_to(base)
            rel_parts = rel.parts
            stem = path.stem
            guessed = guess_name(stem, rel_parts)
            files_out.append(
                {
                    "year_folder": year,
                    "relative_path": rel.as_posix(),
                    "filename": path.name,
                    "ext": ext.lstrip("."),
                    "size_bytes": path.stat().st_size,
                    "guessed_equipment_name": guessed,
                }
            )

    files_out.sort(key=lambda x: (x["year_folder"], x["relative_path"].lower()))
    groups = cluster_groups(files_out)

    payload = {
        "years": ["2018", "2019", "2020"],
        "files": files_out,
        "groups": groups,
    }
    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    by_year = defaultdict(int)
    for f in files_out:
        by_year[f["year_folder"]] += 1

    top20 = sorted(
        ((g["name"], g["file_count"]) for g in groups),
        key=lambda x: (-x[1], x[0].lower()),
    )[:20]

    md_lines = [
        "# Каталог паспортов оборудования (2018–2020)",
        "",
        f"Источник: `{ROOT}`",
        "",
        "## Сводка",
        "",
        f"| Показатель | Значение |",
        f"|------------|----------|",
        f"| Всего файлов | {len(files_out)} |",
        f"| Уникальных групп | {len(groups)} |",
        f"| 2018 | {by_year['2018']} |",
        f"| 2019 | {by_year['2019']} |",
        f"| 2020 | {by_year['2020']} |",
        "",
        "## Топ-20 групп по числу файлов",
        "",
        "| № | Название | Файлов |",
        "|---|----------|--------|",
    ]
    for i, (name, cnt) in enumerate(top20, 1):
        safe = name.replace("|", "\\|")
        md_lines.append(f"| {i} | {safe} | {cnt} |")
    md_lines.extend(
        [
            "",
            f"Полный JSON: `{OUT_JSON}`",
            "",
        ]
    )
    OUT_MD.write_text("\n".join(md_lines), encoding="utf-8")

    print(f"files={len(files_out)} groups={len(groups)}")
    print(f"json={OUT_JSON}")


if __name__ == "__main__":
    main()