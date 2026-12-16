#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сверка групп паспортов с equipment/products на проде."""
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
GROUPS = ROOT / "PASSPORT-GROUPS-MERGED.json"
OUT = ROOT / "PASSPORT-VS-CRM.json"
OUT_MD = ROOT / "PASSPORT-VS-CRM.md"

SKIP = re.compile(
    r"(?i)^(паспорт|сертификат|инструкция|гарантий|рэ\b|акт\b|декларац|"
    r"пб\b|аттесто|накс|справка|штатное|скан|копия|img_|photo)"
)


def clean_passport_name(name: str) -> str:
    s = str(name or "").strip()
    s = re.sub(r"(?i)\bпаспорт(а|ы|ов)?\b", " ", s)
    s = re.sub(r"(?i)\bскан\b|\bкопия\b|\bpdf\b", " ", s)
    s = re.sub(r"\s+", " ", s).strip(" .-_—")
    return s


def load_crm(ssh):
    raw = ssh_psql(
        ssh,
        r"""
COPY (
  SELECT 'equipment', id::text, name,
         coalesce(market_card_key,''),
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
        if len(p) < 3:
            continue
        bases = {normalize_name(p[2])}
        if len(p) > 4 and p[4]:
            bases.add(normalize_name(p[4]))
        items.append(
            {
                "kind": p[0],
                "id": int(p[1]),
                "name": p[2],
                "market_card_key": p[3] or None,
                "bases": {b for b in bases if b},
            }
        )
    return items


def score(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    if len(a) >= 10 and (a in b or b in a):
        return 0.9
    ta = set(re.findall(r"[a-zа-я0-9]{3,}", a))
    tb = set(re.findall(r"[a-zа-я0-9]{3,}", b))
    jac = len(ta & tb) / len(ta | tb) if ta and tb else 0
    seq = SequenceMatcher(None, a, b).ratio()
    return 0.55 * seq + 0.45 * jac


def main() -> int:
    groups = json.loads(GROUPS.read_text(encoding="utf-8"))
    # filter noise groups
    usable = []
    for g in groups:
        name = clean_passport_name(g.get("name") or "")
        if len(name) < 3 or SKIP.search(name):
            continue
        usable.append({**g, "clean": name, "base": normalize_name(name)})

    ssh = ssh_connect()
    try:
        crm = load_crm(ssh)
        print(f"passport groups usable: {len(usable)} / raw {len(groups)}")
        print(f"crm items: {len(crm)}")

        matched = []
        missing = []
        for g in usable:
            best_s, best = 0.0, None
            for c in crm:
                for b in c["bases"]:
                    s = score(g["base"], b)
                    if s > best_s:
                        best_s, best = s, c
            if best and best_s >= 0.72:
                matched.append(
                    {
                        "passport_name": g["name"],
                        "clean": g["clean"],
                        "file_count": g.get("file_count"),
                        "crm_kind": best["kind"],
                        "crm_id": best["id"],
                        "crm_name": best["name"],
                        "market_card_key": best["market_card_key"],
                        "score": round(best_s, 3),
                    }
                )
            else:
                missing.append(
                    {
                        "passport_name": g["name"],
                        "clean": g["clean"],
                        "file_count": g.get("file_count"),
                        "best_score": round(best_s, 3) if best else 0,
                        "best_crm": best["name"] if best else None,
                    }
                )

        report = {
            "passport_groups_usable": len(usable),
            "matched": matched,
            "missing_in_crm": missing,
            "counts": {
                "matched": len(matched),
                "missing": len(missing),
            },
        }
        OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        lines = [
            "# Паспорта vs CRM",
            "",
            f"- Групп паспортов (после очистки): **{len(usable)}**",
            f"- Совпало с CRM: **{len(matched)}**",
            f"- Нет в CRM: **{len(missing)}**",
            "",
            "## Нет в CRM (топ 50)",
        ]
        for m in sorted(missing, key=lambda x: (-(x.get("file_count") or 0), x["clean"]))[:50]:
            lines.append(f"- {m['clean']} (files={m.get('file_count')}, best={m.get('best_score')})")
        OUT_MD.write_text("\n".join(lines), encoding="utf-8")
        print(f"matched={len(matched)} missing={len(missing)}")
        print(f"Wrote {OUT}")
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
