# -*- coding: utf-8 -*-
"""Упаковка контуров и кандидаты перемычек."""
from __future__ import annotations

from typing import Any

from .config import DN_SERIES, GAP_M_MAX, PACK_LIMITS, PATH_M_MAX
from .load_perechen import volume_l


def _dn_compatible(a: int | None, b: int | None) -> bool:
    if a is None or b is None:
        return False
    if a == b:
        return True
    try:
        ia = DN_SERIES.index(a)
        ib = DN_SERIES.index(b)
    except ValueError:
        return abs(a - b) <= 10
    return abs(ia - ib) <= 1


def pack_base_circuits(lines: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """48 линий с изо → промывочные контуры (лимиты S/M/L)."""
    iso_lines = [ln for ln in lines if ln.get("iso_ok") and (ln.get("L_m_iso") or 0) > 0]
    groups: dict[tuple, list] = {}
    for ln in iso_lines:
        key = (ln["kind"], ln.get("pn") or "", ln.get("zone") or "UNK", ln.get("class") or "M")
        groups.setdefault(key, []).append(ln)

    circuits: list[dict[str, Any]] = []
    n = 0
    for key, bucket in sorted(groups.items(), key=lambda x: (x[0][0], x[0][2], x[0][3])):
        kind, pn, zone, klass = key
        lim = PACK_LIMITS.get(klass, PACK_LIMITS["M"])
        # короткие S <3м и длинные L ≥50м — отдельно
        singles = []
        rest = []
        for ln in sorted(bucket, key=lambda x: -(x.get("L_m_iso") or 0)):
            L = ln.get("L_m_iso") or 0
            if klass == "S" and L < 3:
                singles.append(ln)
            elif klass == "L" and L >= 50:
                singles.append(ln)
            else:
                rest.append(ln)

        def flush(chunk: list[dict[str, Any]]):
            nonlocal n
            if not chunk:
                return
            n += 1
            L = sum(x.get("L_m_iso") or 0 for x in chunk)
            S = sum(x.get("S_m2_iso") or 0 for x in chunk)
            # объём: сумма по линиям
            V = 0.0
            for x in chunk:
                v = x.get("V_l_iso")
                if v is None:
                    v = volume_l(x.get("din_mm"), x.get("L_m_iso")) or 0
                V += v
            dns = sorted({x["dn"] for x in chunk if x.get("dn") is not None})
            circuits.append(
                {
                    "id": f"C-{n:03d}",
                    "kind": kind,
                    "pn": pn,
                    "zone": zone,
                    "class": klass,
                    "tags": [x["tag"] for x in chunk],
                    "dns": dns,
                    "dn_main": dns[0] if len(dns) == 1 else (max(dns) if dns else None),
                    "L_m": round(L, 3),
                    "S_m2": round(S, 3),
                    "V_l": round(V, 2),
                    "method": "syringe" if V < 1.0 else "circulation",
                    "source": "iso_pack",
                }
            )

        for ln in singles:
            flush([ln])

        cur: list[dict[str, Any]] = []
        cur_L = 0.0
        for ln in rest:
            L = ln.get("L_m_iso") or 0
            if cur and (len(cur) >= lim["max_lines"] or cur_L + L > lim["max_m"]):
                flush(cur)
                cur, cur_L = [], 0.0
            cur.append(ln)
            cur_L += L
        flush(cur)

    # линии без изо — по одной как «черновик» (оценка позже из 3D)
    for ln in lines:
        if ln.get("iso_ok"):
            continue
        n += 1
        circuits.append(
            {
                "id": f"C-{n:03d}",
                "kind": ln["kind"],
                "pn": ln.get("pn") or "",
                "zone": ln.get("zone") or "UNK",
                "class": ln.get("class") or "M",
                "tags": [ln["tag"]],
                "dns": [ln["dn"]] if ln.get("dn") else [],
                "dn_main": ln.get("dn"),
                "L_m": ln.get("L_m_iso") or ln.get("L_m_3d") or 0,
                "S_m2": ln.get("S_m2_iso") or 0,
                "V_l": ln.get("V_l_iso") or 0,
                "method": "unknown",
                "source": "no_iso_stub",
            }
        )
    return circuits


def _circuit_endpoints(circ: dict[str, Any], lines_by_tag: dict[str, dict]) -> list[dict]:
    pts = []
    for tag in circ["tags"]:
        ln = lines_by_tag.get(tag) or {}
        for ep in ln.get("endpoints") or []:
            pts.append({"tag": tag, **ep})
    return pts


def _min_gap(a: dict, b: dict, lines_by_tag: dict[str, dict]) -> float | None:
    """Мин. расстояние между endpoints; None если координат нет."""
    ea = _circuit_endpoints(a, lines_by_tag)
    eb = _circuit_endpoints(b, lines_by_tag)
    if not ea or not eb:
        return None
    best = None
    for p in ea:
        for q in eb:
            if "x" not in p or "x" not in q:
                continue
            d = ((p["x"] - q["x"]) ** 2 + (p["y"] - q["y"]) ** 2 + (p["z"] - q["z"]) ** 2) ** 0.5
            best = d if best is None else min(best, d)
    return best


def merge_candidates(
    circuits: list[dict[str, Any]],
    lines: list[dict[str, Any]],
    *,
    gap_m: float = GAP_M_MAX,
    path_m: float = PATH_M_MAX,
    mix_go_lo: bool = False,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """
    Перемычки только при реальных 3D endpoints (координаты концов линий).
    Без координат — jumpers пустой, merged = копия базовых контуров + stubs.
    Раньше «assumed gap» давал ложные объединения — запрещено.
    """
    lines_by_tag = {ln["tag"]: ln for ln in lines}
    base = [c for c in circuits if c.get("source") == "iso_pack"]
    stubs = [c for c in circuits if c.get("source") != "iso_pack"]

    has_any_xyz = any(
        isinstance(ep, dict) and "x" in ep
        for ln in lines
        for ep in (ln.get("endpoints") or [])
    )
    if not has_any_xyz:
        # Честный режим: без 3D не объединяем в пространстве
        merged = []
        for i, c in enumerate(base, 1):
            merged.append(
                {
                    "id": f"M-{i:03d}",
                    "base_circuits": [c["id"]],
                    "tags": c["tags"],
                    "kind": c["kind"],
                    "zones": [c.get("zone")],
                    "dns": c.get("dns") or [],
                    "dn_main": c.get("dn_main"),
                    "L_m": c.get("L_m") or 0,
                    "S_m2": c.get("S_m2") or 0,
                    "V_l": c.get("V_l") or 0,
                    "jumper_count": 0,
                    "jumper_m_est": 0,
                    "path_m_est": c.get("L_m") or 0,
                    "method": c.get("method"),
                    "needs_3d_gap": True,
                    "note": "НЕТ 3D-координат — объединение перемычками ЗАПРЕЩЕНО до выгрузки из Navisworks Manage/CSV с endpoints",
                }
            )
        for c in stubs:
            merged.append(
                {
                    "id": f"M-X-{c['id']}",
                    "base_circuits": [c["id"]],
                    "tags": c["tags"],
                    "kind": c["kind"],
                    "zones": [c.get("zone")],
                    "dns": c.get("dns") or [],
                    "dn_main": c.get("dn_main"),
                    "L_m": c.get("L_m") or 0,
                    "S_m2": c.get("S_m2") or 0,
                    "V_l": c.get("V_l") or 0,
                    "jumper_count": 0,
                    "jumper_m_est": 0,
                    "path_m_est": c.get("L_m") or 0,
                    "method": c.get("method"),
                    "needs_3d_gap": True,
                    "note": "нет изометрий и нет 3D",
                }
            )
        return merged, []

    # Union-Find
    parent = {c["id"]: c["id"] for c in base}

    def find(x: str) -> str:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def members(root: str) -> list[dict]:
        return [c for c in base if find(c["id"]) == root]

    def path_len(group: list[dict], extra_gap: float = 0.0, *, assume_gap: float | None = None) -> float:
        """Длина труб + оценка перемычек. Без 3D: дерево ≈ (n-1)*assume_gap."""
        L = sum(c.get("L_m") or 0 for c in group)
        if assume_gap is not None and len(group) > 1:
            L += (len(group) - 1) * assume_gap
        return L + extra_gap

    jumpers: list[dict[str, Any]] = []
    # рёбра-кандидаты
    edges = []
    for i, a in enumerate(base):
        for b in base[i + 1 :]:
            if not mix_go_lo and a["kind"] != b["kind"]:
                continue
            if not _dn_compatible(a.get("dn_main"), b.get("dn_main")):
                continue
            same_zone = a.get("zone") == b.get("zone")
            gap = _min_gap(a, b, lines_by_tag)
            needs_3d = gap is None
            if gap is not None and gap > gap_m:
                continue
            # Без координат — только та же зона и тот же DN (не «сосед»),
            # иначе получается один гигантский кандидат.
            if needs_3d:
                if not same_zone:
                    continue
                if a.get("dn_main") != b.get("dn_main"):
                    continue
            ra, rb = find(a["id"]), find(b["id"])
            if ra == rb:
                continue
            ga, gb = members(ra), members(rb)
            assume = None if gap is not None else gap_m
            link = gap if gap is not None else gap_m
            if path_len(ga, assume_gap=assume) + path_len(gb, assume_gap=assume) + link > path_m:
                continue
            edges.append(
                {
                    "a": a["id"],
                    "b": b["id"],
                    "gap_m": gap,
                    "needs_3d_gap": needs_3d,
                    "same_zone": same_zone,
                    "score": (0 if same_zone else 1, gap if gap is not None else 9.0),
                }
            )

    edges.sort(key=lambda e: e["score"])
    for e in edges:
        ra, rb = find(e["a"]), find(e["b"])
        if ra == rb:
            continue
        ga, gb = members(ra), members(rb)
        assume = None if e["gap_m"] is not None else gap_m
        link = e["gap_m"] if e["gap_m"] is not None else gap_m
        if path_len(ga, assume_gap=assume) + path_len(gb, assume_gap=assume) + link > path_m:
            continue
        parent[rb] = ra
        jumpers.append(
            {
                "from_circuit": e["a"],
                "to_circuit": e["b"],
                "from_tags": next(c["tags"] for c in base if c["id"] == e["a"]),
                "to_tags": next(c["tags"] for c in base if c["id"] == e["b"]),
                "gap_m": e["gap_m"],
                "needs_3d_gap": e["needs_3d_gap"],
                "status": "candidate_assumed_gap" if e["needs_3d_gap"] else "ok_3d",
                "note": "проверить расстояние ≤10 м по 3D" if e["needs_3d_gap"] else "",
            }
        )

    # собрать merged
    roots = sorted({find(c["id"]) for c in base})
    merged: list[dict[str, Any]] = []
    for i, root in enumerate(roots, 1):
        group = members(root)
        tags = []
        for c in group:
            tags.extend(c["tags"])
        dns = sorted({d for c in group for d in (c.get("dns") or [])})
        L = sum(c.get("L_m") or 0 for c in group)
        S = sum(c.get("S_m2") or 0 for c in group)
        V = sum(c.get("V_l") or 0 for c in group)
        j_here = [
            j
            for j in jumpers
            if find(j["from_circuit"]) == root and find(j["to_circuit"]) == root
        ]
        j_len = sum((j["gap_m"] if j["gap_m"] is not None else gap_m) for j in j_here)
        merged.append(
            {
                "id": f"M-{i:03d}",
                "base_circuits": [c["id"] for c in group],
                "tags": tags,
                "kind": group[0]["kind"],
                "zones": sorted({c.get("zone") for c in group}),
                "dns": dns,
                "dn_main": max(dns) if dns else None,
                "L_m": round(L, 3),
                "S_m2": round(S, 3),
                "V_l": round(V, 2),
                "jumper_count": len(j_here),
                "jumper_m_est": round(j_len, 2),
                "path_m_est": round(L + j_len, 2),
                "method": "syringe" if V < 1.0 else "circulation",
                "needs_3d_gap": any(j.get("needs_3d_gap") for j in j_here) or len(group) > 1,
                "note": "объединение кандидатное — подтвердить gap по NWD/CSV"
                if len(group) > 1
                else "",
            }
        )

    # stubs как одиночные merged
    for c in stubs:
        merged.append(
            {
                "id": f"M-X-{c['id']}",
                "base_circuits": [c["id"]],
                "tags": c["tags"],
                "kind": c["kind"],
                "zones": [c.get("zone")],
                "dns": c.get("dns") or [],
                "dn_main": c.get("dn_main"),
                "L_m": c.get("L_m") or 0,
                "S_m2": c.get("S_m2") or 0,
                "V_l": c.get("V_l") or 0,
                "jumper_count": 0,
                "jumper_m_est": 0,
                "path_m_est": c.get("L_m") or 0,
                "method": c.get("method"),
                "needs_3d_gap": True,
                "note": "нет изометрий — длина/объём из 3D после выгрузки",
            }
        )

    return merged, jumpers
