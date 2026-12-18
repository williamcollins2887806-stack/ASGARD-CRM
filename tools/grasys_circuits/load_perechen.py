# -*- coding: utf-8 -*-
"""Чтение Excel-перечня линий Грасис."""
from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any

from openpyxl import load_workbook

from .config import PERECHEN_XLSX

TIP_RE = re.compile(r"^\s*(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)", re.I)
# GO-1761, GO-1761A, GO-1728B …
SHORT_RE = re.compile(r"^(GO|LO)-(\d+[A-Za-z]*)", re.I)


def _f(x) -> float | None:
    if x is None or x == "" or x == "—":
        return None
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def _i(x) -> int | None:
    v = _f(x)
    return int(v) if v is not None else None


def parse_tip(tip: str | None) -> tuple[float | None, float | None, float | None]:
    """Возвращает (D_out_mm, s_mm, din_mm)."""
    if not tip:
        return None, None, None
    m = TIP_RE.match(str(tip).replace(",", "."))
    if not m:
        return None, None, None
    d = float(m.group(1))
    s = float(m.group(2))
    return d, s, d - 2 * s


def short_tag(full: str) -> str:
    m = SHORT_RE.match(str(full or "").strip())
    if m:
        return f"{m.group(1).upper()}-{m.group(2)}"
    return str(full or "").strip()


def dn_class(dn: int | None) -> str:
    if dn is None:
        return "M"
    if dn <= 32:
        return "S"
    if dn <= 80:
        return "M"
    return "L"


def zone_from_album(album: str | None) -> str:
    a = str(album or "").strip()
    if not a or a in ("—", "-", "–"):
        return "UNK"
    for z in ("1300", "1200", "1500", "1600", "1000"):
        if z in a:
            return z
    return "UNK"


def volume_l(din_mm: float | None, length_m: float | None) -> float | None:
    if din_mm is None or length_m is None or din_mm <= 0 or length_m < 0:
        return None
    r = din_mm / 2000.0
    return math.pi * r * r * length_m * 1000.0


def load_perechen(path: Path | None = None) -> dict[str, Any]:
    path = path or PERECHEN_XLSX
    wb = load_workbook(str(path), data_only=True)
    ws = wb["Линии под обезжиривание"]
    lines: list[dict[str, Any]] = []
    for r in range(2, ws.max_row + 1):
        full = ws.cell(r, 2).value
        if not full:
            continue
        if str(full).strip().upper().startswith("ИТОГО"):
            continue
        tip = ws.cell(r, 6).value
        d_out, s, din = parse_tip(str(tip) if tip else None)
        iso_raw = str(ws.cell(r, 10).value or "").lower()
        iso_ok = "переданы" in iso_raw and "не переданы" not in iso_raw
        L = _f(ws.cell(r, 11).value)
        S = _f(ws.cell(r, 12).value)
        dn = _i(ws.cell(r, 4).value)
        if din is None and dn is not None:
            # грубо: din ≈ DN, если типоразмер не распарсился
            din = float(dn)
        short = short_tag(str(full))
        kind = short[:2].upper() if short.startswith(("GO", "LO")) else "??"
        album = ws.cell(r, 8).value
        lines.append(
            {
                "n": _i(ws.cell(r, 1).value) or len(lines) + 1,
                "full": str(full).strip(),
                "tag": short,
                "kind": kind,
                "src": ws.cell(r, 3).value,
                "dn": dn,
                "pn": str(ws.cell(r, 5).value or ""),
                "tip": str(tip or ""),
                "mat": ws.cell(r, 7).value,
                "album": None if not album or str(album) in ("—", "-") else str(album),
                "sheets": ws.cell(r, 9).value,
                "iso_ok": iso_ok,
                "iso_raw": ws.cell(r, 10).value,
                "L_m_iso": L,
                "S_m2_iso": S,
                "d_out_mm": d_out,
                "s_mm": s,
                "din_mm": din,
                "V_l_iso": volume_l(din, L),
                "zone": zone_from_album(str(album) if album else None),
                "class": dn_class(dn),
                "L_m_3d": None,
                "S_m2_3d": None,
                "V_l_3d": None,
                "guid_3d": [],
                "endpoints": [],
                "bbox": None,
            }
        )

    # детализация по трубам — агрегаты по short tag
    det: dict[str, list[dict[str, Any]]] = {}
    if "Детализация по трубам" in wb.sheetnames:
        w2 = wb["Детализация по трубам"]
        for r in range(2, w2.max_row + 1):
            tag = str(w2.cell(r, 2).value or "").strip()
            if not tag:
                continue
            # нормализуем GO-0340
            if not tag.startswith(("GO-", "LO-")) and "-" not in tag:
                pass
            tag_n = short_tag(tag) if SHORT_RE.match(tag) else tag
            if not SHORT_RE.match(tag) and tag.count("-") == 1:
                tag_n = tag  # уже short
            elif SHORT_RE.match(tag):
                tag_n = short_tag(tag)
            else:
                # лист хранит GO-0340 без полного шифра
                tag_n = tag
            seg = {
                "tag": tag_n,
                "pos": w2.cell(r, 3).value,
                "L_m": _f(w2.cell(r, 4).value),
                "D_mm": _f(w2.cell(r, 5).value),
                "s_mm": _f(w2.cell(r, 6).value),
                "S_m2": _f(w2.cell(r, 7).value),
            }
            det.setdefault(tag_n, []).append(seg)

    for ln in lines:
        segs = det.get(ln["tag"]) or []
        ln["segments_iso"] = segs
        if segs and not ln["L_m_iso"]:
            ln["L_m_iso"] = sum(s["L_m"] or 0 for s in segs) or None
            ln["S_m2_iso"] = sum(s["S_m2"] or 0 for s in segs) or None
            if ln["din_mm"] is None and segs[0].get("D_mm") and segs[0].get("s_mm"):
                ln["d_out_mm"] = segs[0]["D_mm"]
                ln["s_mm"] = segs[0]["s_mm"]
                ln["din_mm"] = segs[0]["D_mm"] - 2 * segs[0]["s_mm"]
            ln["V_l_iso"] = volume_l(ln["din_mm"], ln["L_m_iso"])

    return {
        "source": str(path),
        "lines": lines,
        "counts": {
            "total": len(lines),
            "go": sum(1 for x in lines if x["kind"] == "GO"),
            "lo": sum(1 for x in lines if x["kind"] == "LO"),
            "with_iso": sum(1 for x in lines if x["iso_ok"]),
            "without_iso": sum(1 for x in lines if not x["iso_ok"]),
        },
    }
