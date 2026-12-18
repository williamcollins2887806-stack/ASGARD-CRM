# -*- coding: utf-8 -*-
"""Лист фланцев и переходников фланец→ёлка."""
from __future__ import annotations

from typing import Any

from .config import FLANGE_MAP


def flange_rows(merged: list[dict[str, Any]], lines: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_tag = {ln["tag"]: ln for ln in lines}
    rows = []
    for m in merged:
        # точки подключения: «начало» и «конец» контура — две строки на ends
        tags = m.get("tags") or []
        if not tags:
            continue
        end_tags = [tags[0], tags[-1]] if len(tags) > 1 else [tags[0]]
        # уникальные концы
        seen = set()
        for role, tag in (("вход", end_tags[0]), ("выход", end_tags[-1])):
            key = (m["id"], tag, role)
            if key in seen:
                continue
            seen.add(key)
            ln = by_tag.get(tag) or {}
            dn = ln.get("dn") or m.get("dn_main")
            fmap = FLANGE_MAP.get(int(dn), {}) if dn is not None else {}
            method = m.get("method") or "circulation"
            need_adapter = True
            adapter_note = fmap.get("hose_barb") or "уточнить"
            if method == "syringe":
                need_adapter = True
                adapter_note = (fmap.get("hose_barb") or "малая ёлка") + " (шприц / малый шланг)"
            elif method == "unknown":
                adapter_note = "после 3D/изо"

            rows.append(
                {
                    "merged_id": m["id"],
                    "role": role,
                    "line_tag": tag,
                    "line_full": ln.get("full") or tag,
                    "dn": dn,
                    "tip": ln.get("tip") or "",
                    "end_type": "фланец (assumed)",
                    "flange": fmap.get("flange") or f"DN{dn} (уточнить)",
                    "bolts": fmap.get("bolt") or "",
                    "need_flange_to_barb": "да" if need_adapter else "нет",
                    "barb": adapter_note,
                    "hose_dn": fmap.get("hose_dn") or "",
                    "method": method,
                    "status": "assumed",
                    "note": "сверить по изометрии / NWD; стандарт фланца уточнить у Грасис",
                }
            )
        # перемычки внутри merged — тоже точки под шланг
        if (m.get("jumper_count") or 0) > 0:
            rows.append(
                {
                    "merged_id": m["id"],
                    "role": "перемычка",
                    "line_tag": "+".join(tags[:3]) + ("…" if len(tags) > 3 else ""),
                    "line_full": "",
                    "dn": m.get("dn_main"),
                    "tip": "",
                    "end_type": "шланг между контурами",
                    "flange": "—",
                    "bolts": "",
                    "need_flange_to_barb": "да (на обоих торцах)",
                    "barb": FLANGE_MAP.get(int(m["dn_main"] or 0), {}).get("hose_barb") or "ёлка",
                    "hose_dn": FLANGE_MAP.get(int(m["dn_main"] or 0), {}).get("hose_dn") or "",
                    "method": m.get("method"),
                    "status": "assumed",
                    "note": f"оценка длины перемычек {m.get('jumper_m_est')} м; проверить gap≤10 м",
                }
            )
    return rows
