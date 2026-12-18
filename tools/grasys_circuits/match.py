# -*- coding: utf-8 -*-
"""Сверка линий с изометриями / 3D CSV."""
from __future__ import annotations

import csv
import re
from pathlib import Path
from typing import Any

from .config import LEN_MATCH_ABS_M, LEN_MATCH_PCT
from .load_perechen import SHORT_RE, short_tag  # SHORT_RE already allows GO-1761A


def load_nwd_csv(path: Path) -> dict[str, dict[str, Any]]:
    """Ожидает CSV из Selection Inspector: колонки с Tag/Line/Name, Length, Size."""
    by_tag: dict[str, dict[str, Any]] = {}
    if not path.exists():
        return by_tag
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            blob = " ".join(str(v or "") for v in row.values())
            m = SHORT_RE.search(blob) or SHORT_RE.search(str(row.get("Item Name") or row.get("Name") or ""))
            tag = None
            for key in ("Line Number", "Line", "Tag", "Item Name", "Name"):
                if row.get(key) and SHORT_RE.search(str(row[key])):
                    tag = short_tag(str(row[key]))
                    break
            if not tag and m:
                tag = f"{m.group(1).upper()}-{m.group(2)}"
            if not tag:
                continue
            length = None
            for key in ("Length", "Length (m)", "Длина", "l"):
                if row.get(key):
                    try:
                        length = float(str(row[key]).replace(",", "."))
                    except ValueError:
                        pass
            guid = row.get("Guid") or row.get("GUID") or row.get("Id") or ""
            entr = by_tag.setdefault(
                tag,
                {"tag": tag, "L_m_3d": 0.0, "guid_3d": [], "raw_rows": 0, "props": {}},
            )
            entr["raw_rows"] += 1
            if length:
                entr["L_m_3d"] = (entr["L_m_3d"] or 0) + length
            if guid and guid not in entr["guid_3d"]:
                entr["guid_3d"].append(guid)
            entr["props"] = row
    return by_tag


def match_lines(lines: list[dict[str, Any]], nwd_by_tag: dict[str, dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    nwd_by_tag = nwd_by_tag or {}
    out = []
    for ln in lines:
        tag = ln["tag"]
        nwd = nwd_by_tag.get(tag)
        status = "ok"
        notes = []
        dL_pct = None
        dL_m = None

        if not ln["iso_ok"]:
            status = "missing_iso"
            notes.append("изометрии не переданы")

        if nwd:
            ln["L_m_3d"] = nwd.get("L_m_3d") or None
            ln["guid_3d"] = nwd.get("guid_3d") or []
            if ln["L_m_iso"] and ln["L_m_3d"]:
                dL_m = abs(ln["L_m_3d"] - ln["L_m_iso"])
                dL_pct = 100.0 * dL_m / max(ln["L_m_iso"], 1e-9)
                lim = max(LEN_MATCH_ABS_M, ln["L_m_iso"] * LEN_MATCH_PCT / 100.0)
                if dL_m > lim:
                    status = "len_mismatch" if status == "ok" else status
                    notes.append(f"ΔL={dL_m:.2f} м ({dL_pct:.1f}%)")
        else:
            if status == "ok":
                status = "missing_3d"
            notes.append("нет в выгрузке 3D (CSV пока нет)" if not nwd_by_tag else "нет тега в 3D")

        if ln["iso_ok"] and ln["L_m_iso"] is None:
            status = "iso_incomplete"
            notes.append("изо есть, длина пустая")

        out.append(
            {
                "tag": tag,
                "full": ln["full"],
                "kind": ln["kind"],
                "dn": ln["dn"],
                "zone": ln["zone"],
                "iso_ok": ln["iso_ok"],
                "L_m_iso": ln["L_m_iso"],
                "S_m2_iso": ln["S_m2_iso"],
                "V_l_iso": ln["V_l_iso"],
                "L_m_3d": ln.get("L_m_3d"),
                "status": status,
                "dL_m": dL_m,
                "dL_pct": dL_pct,
                "note": "; ".join(notes),
            }
        )
    return out
