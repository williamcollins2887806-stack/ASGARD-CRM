#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сверка FACE KIT Excel с CRM + чистые имена из PDF-паспортов."""
from __future__ import annotations

import json
import re
import sys
from difflib import SequenceMatcher
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from osv01_vs_equipment_reconcile import normalize_name, ssh_connect, ssh_psql  # noqa: E402

ROOT = Path(__file__).resolve().parents[1] / "tests" / "reports"
EXCEL = ROOT / "PASSPORT-EXCEL-EQUIPMENT.json"
OUT = ROOT / "FACEKIT-VS-CRM.json"
OUT_MD = ROOT / "FACEKIT-VS-CRM.md"


def score(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    if len(a) >= 12 and (a in b or b in a):
        return 0.9
    ta = set(re.findall(r"[a-zа-я0-9]{3,}", a))
    tb = set(re.findall(r"[a-zа-я0-9]{3,}", b))
    jac = len(ta & tb) / len(ta | tb) if ta and tb else 0
    return 0.5 * SequenceMatcher(None, a, b).ratio() + 0.5 * jac


def load_crm(ssh):
    raw = ssh_psql(
        ssh,
        r"""
COPY (
  SELECT 'equipment', id::text, name, coalesce(market_card_key,''),
         coalesce(attrs->>'full_name', attrs->>'osv_name', attrs->>'osv01_name','')
  FROM equipment WHERE deleted_at IS NULL AND coalesce(is_active,true)
  UNION ALL
  SELECT 'product', id::text, name, coalesce(market_card_key,''), ''
  FROM products WHERE deleted_at IS NULL
) TO STDOUT WITH (FORMAT text, DELIMITER E'\t', NULL '')
""",
        "crm",
    )
    items = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        p = line.split("\t")
        bases = {normalize_name(p[2])}
        if len(p) > 4 and p[4]:
            bases.add(normalize_name(p[4]))
        items.append({"kind": p[0], "id": int(p[1]), "name": p[2], "key": p[3] or None, "bases": bases})
    return items


def main() -> int:
    rows = json.loads(EXCEL.read_text(encoding="utf-8"))
    # unique by name
    by_name = {}
    for r in rows:
        name = str(r.get("название") or r.get("Наименование") or "").strip()
        if not name or name.lower() in ("столбец1", "наименование", "none"):
            continue
        # skip Face Kit header junk
        if re.match(r"^столбец\d+$", name, re.I):
            continue
        b = normalize_name(name)
        if b not in by_name:
            by_name[b] = {
                "name": name,
                "facekit_id": r.get("инв_номер") or r.get("ID"),
                "serial": r.get("серийник"),
                "brand": (r.get("колонки") or {}).get("Бренд"),
                "category": (r.get("колонки") or {}).get("Категория") or (r.get("колонки") or {}).get("Товарная категория"),
                "qty": (r.get("колонки") or {}).get("Кол-во") or 1,
                "status": (r.get("колонки") or {}).get("Статус"),
            }

    ssh = ssh_connect()
    try:
        crm = load_crm(ssh)
        print(f"facekit unique: {len(by_name)}, crm: {len(crm)}", flush=True)
        # token index
        from collections import defaultdict

        idx = defaultdict(list)
        for c in crm:
            for cb in c["bases"]:
                for t in set(re.findall(r"[a-zа-я0-9]{4,}", cb)):
                    idx[t].append(c)

        matched, missing = [], []
        for b, item in by_name.items():
            toks = set(re.findall(r"[a-zа-я0-9]{4,}", b))
            cands = []
            seen = set()
            for t in toks:
                for c in idx.get(t, []):
                    if c["id"] in seen:
                        continue
                    seen.add(c["id"])
                    cands.append(c)
            if not cands:
                cands = crm[:500]  # fallback slice only
            best_s, best = 0.0, None
            for c in cands:
                for cb in c["bases"]:
                    s = score(b, cb)
                    if s > best_s:
                        best_s, best = s, c
            if best and best_s >= 0.72:
                matched.append({**item, "crm_kind": best["kind"], "crm_id": best["id"], "crm_name": best["name"], "score": round(best_s, 3), "market_card_key": best["key"]})
            else:
                missing.append({**item, "best_score": round(best_s, 3) if best else 0, "best_crm": best["name"] if best else None})

        report = {
            "facekit_unique": len(by_name),
            "matched": len(matched),
            "missing": len(missing),
            "missing_rows": sorted(missing, key=lambda x: x["name"]) ,
            "matched_sample": matched[:30],
        }
        OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        lines = [
            "# Face Kit vs CRM",
            "",
            f"- Уникальных в Face Kit: **{len(by_name)}**",
            f"- Есть в CRM: **{len(matched)}**",
            f"- Нет в CRM: **{len(missing)}**",
            "",
            "## Нет в CRM (первые 60)",
        ]
        for m in missing[:60]:
            lines.append(f"- {m['name']} | cat={m.get('category')} | best={m.get('best_score')}")
        if len(missing) > 60:
            lines.append(f"- … и ещё {len(missing)-60}")
        OUT_MD.write_text("\n".join(lines), encoding="utf-8")
        print(f"matched={len(matched)} missing={len(missing)}")
        print(f"Wrote {OUT_MD}")
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
