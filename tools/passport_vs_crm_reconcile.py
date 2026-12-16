#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сверка групп паспортов (архив) с карточками маркетплейса CRM (equipment + products).

Usage:
  python tools/passport_vs_crm_reconcile.py
  python tools/passport_vs_crm_reconcile.py --groups tests/reports/PASSPORT-GROUPS-MERGED.json
"""
from __future__ import annotations

import json
import re
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))

from osv01_vs_equipment_reconcile import (  # noqa: E402
    best_matches,
    model_codes,
    normalize_name,
    prep_equipment,
    similarity_pair,
    ssh_connect,
    ssh_psql,
    tokens,
)

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_GROUPS = ROOT / "tests" / "reports" / "PASSPORT-GROUPS-MERGED.json"
DEFAULT_EXCEL = ROOT / "tests" / "reports" / "PASSPORT-EXCEL-EQUIPMENT.json"
OUT_JSON = ROOT / "tests" / "reports" / "PASSPORT-VS-CRM.json"
OUT_MD = ROOT / "tests" / "reports" / "PASSPORT-VS-CRM.md"

SPACE_RE = re.compile(r"\s+")
PASSPORT_WORD_RE = re.compile(r"\bпаспорт\w*\b", re.I)
LEAD_NUM_RE = re.compile(r"^\d+[\s._\-]+")


def passport_normalize(name: str) -> str:
    s = normalize_name(name)
    s = PASSPORT_WORD_RE.sub(" ", s)
    s = LEAD_NUM_RE.sub("", s)
    s = re.sub(r"[^\wа-яa-z0-9./\-]+", " ", s, flags=re.I)
    s = SPACE_RE.sub(" ", s).strip()
    return s


def load_passport_groups(path: Path) -> list[dict]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    groups = []
    for row in raw:
        name = str(row.get("name") or "").strip()
        if not name:
            continue
        groups.append(
            {
                "passport_name": name,
                "file_count": int(row.get("file_count") or 0),
                "sources": row.get("sources") or [],
                "base": passport_normalize(name),
            }
        )
    return groups


def load_crm_market(ssh) -> list[dict]:
    sql = """
COPY (
  SELECT 'equipment'::text,
         e.id::text,
         COALESCE(e.name, ''),
         COALESCE(e.market_card_key, ''),
         COALESCE(e.attrs->>'full_name', ''),
         COALESCE(e.status, '')
  FROM equipment e
  WHERE e.deleted_at IS NULL
  UNION ALL
  SELECT 'product'::text,
         p.id::text,
         COALESCE(p.name, ''),
         COALESCE(p.market_card_key, ''),
         '',
         ''
  FROM products p
  WHERE p.deleted_at IS NULL
) TO STDOUT WITH (FORMAT text, DELIMITER E'\\t', NULL '')
"""
    raw = ssh_psql(ssh, sql, "passport_crm")
    items: list[dict] = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) < 4:
            continue
        kind, eid_s, name = parts[0], parts[1], parts[2]
        market_card_key = parts[3] or None
        full_name = parts[4] if len(parts) > 4 else ""
        try:
            eid = int(eid_s)
        except ValueError:
            continue
        label = name.strip()
        bases = {passport_normalize(label)}
        if full_name.strip():
            bases.add(passport_normalize(full_name))
        # primary base for similarity — longer meaningful string
        base = max(bases, key=len) if bases else ""
        items.append(
            {
                "crm_kind": kind,
                "id": eid,
                "name": label,
                "market_card_key": market_card_key or None,
                "base": base,
                "bases": bases,
            }
        )
    return items


def prep_crm_index(crm: list[dict]) -> dict[str, list[dict]]:
    for row in crm:
        row["_tokens"] = set()
        row["_models"] = set()
        for b in row["bases"]:
            if not b:
                continue
            row["_tokens"] |= tokens(b)
            row["_models"] |= model_codes(b)
        # fallback display name tokens
        if not row["_tokens"]:
            row["_tokens"] = tokens(row["name"])
        if not row["_models"]:
            row["_models"] = model_codes(row["name"])
    return prep_equipment(crm)


def similarity_passport(passport_name: str, crm_row: dict, pp_toks, pp_models) -> float:
    best = 0.0
    pp_base = passport_normalize(passport_name)
    for b in crm_row["bases"]:
        if not b:
            continue
        fake_eq = {**crm_row, "base": b, "_tokens": tokens(b), "_models": model_codes(b)}
        fake_osv = {
            "name": passport_name,
            "_tokens": pp_toks,
            "_models": pp_models,
        }
        s = similarity_pair(passport_name, fake_eq, osv_toks=pp_toks, osv_models=pp_models)
        if pp_base and b and (pp_base == b or (len(pp_base) >= 14 and pp_base in b) or (len(b) >= 14 and b in pp_base)):
            s = max(s, 0.88)
        if s > best:
            best = s
    return best


def best_passport_match(group: dict, crm: list[dict], index: dict) -> tuple[float, dict | None]:
    pp_toks = tokens(group["base"]) or tokens(group["passport_name"])
    pp_models = model_codes(group["passport_name"])
    osv_item = {
        "name": group["passport_name"],
        "base": group["base"],
        "_tokens": pp_toks,
        "_models": pp_models,
    }
    used: set[int] = set()
    pool_matches = best_matches(osv_item, crm, used, index=index)
    if pool_matches:
        score, row = pool_matches[0]
        # refine with multi-base similarity
        refined = similarity_passport(group["passport_name"], row, pp_toks, pp_models)
        return max(score, refined), row

    best_s, best = 0.0, None
    for row in crm:
        s = similarity_passport(group["passport_name"], row, pp_toks, pp_models)
        if s > best_s:
            best_s, best = s, row
    return best_s, best


def main() -> int:
    import argparse

    ap = argparse.ArgumentParser()
    ap.add_argument("--groups", default=str(DEFAULT_GROUPS))
    ap.add_argument("--excel", default=str(DEFAULT_EXCEL))
    ap.add_argument("--threshold", type=float, default=0.58)
    args = ap.parse_args()

    groups_path = Path(args.groups)
    if not groups_path.exists():
        print(f"FAIL: {groups_path}")
        return 1

    groups = load_passport_groups(groups_path)
    excel_meta = None
    excel_path = Path(args.excel)
    if excel_path.exists():
        excel_rows = json.loads(excel_path.read_text(encoding="utf-8"))
        excel_meta = {"path": str(excel_path), "row_count": len(excel_rows)}

    ssh = ssh_connect()
    try:
        crm = load_crm_market(ssh)
        index = prep_crm_index(crm)

        matched: list[dict] = []
        missing: list[dict] = []
        matched_crm_keys: set[str] = set()

        for g in sorted(groups, key=lambda x: (-x["file_count"], x["passport_name"].lower())):
            score, hit = best_passport_match(g, crm, index)
            if hit and score >= args.threshold:
                key = f"{hit['crm_kind']}:{hit['id']}"
                matched_crm_keys.add(key)
                matched.append(
                    {
                        "passport_name": g["passport_name"],
                        "crm_kind": hit["crm_kind"],
                        "crm_id": hit["id"],
                        "crm_name": hit["name"],
                        "market_card_key": hit.get("market_card_key"),
                        "score": round(float(score), 3),
                    }
                )
            else:
                missing.append(
                    {
                        "passport_name": g["passport_name"],
                        "file_count": g["file_count"],
                    }
                )

        crm_without = [r for r in crm if f"{r['crm_kind']}:{r['id']}" not in matched_crm_keys]
        sample = [
            {
                "crm_kind": r["crm_kind"],
                "crm_id": r["id"],
                "crm_name": r["name"],
                "market_card_key": r.get("market_card_key"),
            }
            for r in crm_without[:40]
        ]

        report = {
            "at": datetime.now(timezone.utc).isoformat(),
            "groups_source": str(groups_path),
            "passport_excel": excel_meta,
            "threshold": args.threshold,
            "counts": {
                "passport_groups": len(groups),
                "crm_total": len(crm),
                "crm_equipment": sum(1 for r in crm if r["crm_kind"] == "equipment"),
                "crm_products": sum(1 for r in crm if r["crm_kind"] == "product"),
                "matched": len(matched),
                "missing_in_crm": len(missing),
                "crm_without_passport": len(crm_without),
            },
            "matched": matched,
            "missing_in_crm": missing,
            "crm_without_passport": {
                "count": len(crm_without),
                "sample": sample,
            },
        }

        OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
        OUT_JSON.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

        missing_sorted = sorted(missing, key=lambda x: (-x["file_count"], x["passport_name"].lower()))
        lines = [
            "# Паспорта (группы) ↔ CRM маркетплейс",
            "",
            f"- Время: `{report['at']}`",
            f"- Групп паспортов: **{report['counts']['passport_groups']}**",
            f"- CRM (equipment+products): **{report['counts']['crm_total']}** "
            f"(equipment {report['counts']['crm_equipment']}, products {report['counts']['crm_products']})",
            f"- Совпало (score ≥ {args.threshold}): **{report['counts']['matched']}**",
            f"- Нет в CRM: **{report['counts']['missing_in_crm']}**",
            f"- CRM без паспортной группы: **{report['counts']['crm_without_passport']}**",
            "",
            "## Топ-40 missing_in_crm (по числу файлов)",
            "",
        ]
        for m in missing_sorted[:40]:
            lines.append(f"- **{m['file_count']}** файлов — {m['passport_name']}")
        OUT_MD.write_text("\n".join(lines), encoding="utf-8")

        c = report["counts"]
        print(f"Report: {OUT_JSON}")
        print(f"Markdown: {OUT_MD}")
        print(
            f"SUMMARY passport_groups={c['passport_groups']} matched={c['matched']} "
            f"missing_in_crm={c['missing_in_crm']} crm_without_passport={c['crm_without_passport']}"
        )
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())