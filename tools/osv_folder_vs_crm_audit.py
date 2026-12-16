#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Аудит всех ОСВ в папке vs CRM (equipment + products).

Usage:
  python tools/osv_folder_vs_crm_audit.py
"""
from __future__ import annotations

import json
import re
import sys
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))

import openpyxl  # noqa: E402
import xlrd  # noqa: E402
from osv01_vs_equipment_reconcile import (  # noqa: E402
    normalize_name,
    ssh_connect,
    ssh_psql,
)

FOLDER = Path(r"D:\СРМ\Учредительные документы\Бух. отчеты\ОСВ")
OUT = Path(__file__).resolve().parents[1] / "tests" / "reports" / "OSV-FOLDER-AUDIT.json"
OUT_MD = OUT.with_suffix(".md")

SKIP_START = (
    "ооо",
    "оборотно",
    "единица",
    "выводимые",
    "счет",
    "основные средства",
    "номенклатура",
    "итого",
    "ответственный",
)
ACCOUNT_RE = re.compile(r"^(мц\.?\d+|10(\.\d+)?|01(\.\d+)?|68|69|84)\b", re.I)
SPACE_RE = re.compile(r"\s+")


def is_header(name: str) -> bool:
    low = name.strip().lower()
    if not low:
        return True
    if any(low.startswith(s) for s in SKIP_START):
        return True
    if ACCOUNT_RE.match(low):
        return True
    if "инвентарь и хозяйственные" in low:
        return True
    return False


def parse_mc04(path: Path) -> list[dict]:
    """МЦ.04: строка номенклатуры (БУ+сумма), следующая — Кол.+qty."""
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    ws = wb[wb.sheetnames[0]]
    rows = list(ws.iter_rows(values_only=True))
    wb.close()
    items = []
    i = 0
    while i < len(rows):
        row = rows[i]
        name = row[0] if row else None
        if not name or not str(name).strip():
            i += 1
            continue
        name = str(name).strip()
        if is_header(name):
            i += 1
            continue
        # ending debit often col index 6 (G) in H-wide sheet; try several
        price = None
        for idx in (6, 5, 2, 4):
            if idx < len(row) and isinstance(row[idx], (int, float)) and row[idx] > 0:
                price = float(row[idx])
                break
        qty = 1.0
        # next row Кол.
        if i + 1 < len(rows):
            nxt = rows[i + 1]
            marker = nxt[1] if len(nxt) > 1 else None
            if marker and str(marker).strip().lower().startswith("кол"):
                for idx in (6, 5, 2, 4):
                    if idx < len(nxt) and isinstance(nxt[idx], (int, float)) and nxt[idx] > 0:
                        qty = float(nxt[idx])
                        break
                i += 2
            else:
                i += 1
        else:
            i += 1
        if price is None and qty <= 0:
            continue
        items.append(
            {
                "name": name,
                "base": normalize_name(name),
                "price": round(price, 2) if price is not None else None,
                "qty": qty,
                "source": path.name,
                "account": "МЦ.04",
            }
        )
    # dedupe by base keep max price/qty sum
    by = {}
    for it in items:
        b = it["base"]
        if b not in by:
            by[b] = it
        else:
            # same name again — take larger ending balance / sum qty carefully
            if (it["price"] or 0) > (by[b]["price"] or 0):
                by[b]["price"] = it["price"]
            by[b]["qty"] = max(by[b]["qty"], it["qty"])
    return list(by.values())


def parse_osv01_xlsx(path: Path) -> list[dict]:
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    ws = wb[wb.sheetnames[0]]
    items = []
    for row in ws.iter_rows(values_only=True):
        if not row or row[0] is None:
            continue
        name = str(row[0]).strip()
        if is_header(name):
            continue
        price = None
        for idx in (5, 1, 3):
            if idx < len(row) and isinstance(row[idx], (int, float)) and row[idx] > 0:
                price = float(row[idx])
                break
        if price is None:
            continue
        items.append(
            {
                "name": name,
                "base": normalize_name(name),
                "price": round(price, 2),
                "qty": 1.0,
                "source": path.name,
                "account": "01",
            }
        )
    wb.close()
    # unique by name raw then base
    seen = set()
    out = []
    for it in items:
        if it["name"].lower() in seen:
            continue
        seen.add(it["name"].lower())
        out.append(it)
    return out


def parse_osv10_xls(path: Path) -> list[dict]:
    book = xlrd.open_workbook(str(path))
    sh = book.sheet_by_index(0)
    items = []
    for r in range(sh.nrows):
        name = sh.cell_value(r, 0)
        if name is None or str(name).strip() == "":
            continue
        name = str(name).strip()
        if is_header(name):
            continue
        # try find numeric ending balance in row
        price = None
        nums = []
        for c in range(1, sh.ncols):
            v = sh.cell_value(r, c)
            if isinstance(v, float) and v > 0:
                nums.append(v)
            elif isinstance(v, str):
                continue
        if nums:
            # typically last debit-ish is ending; take last positive
            price = float(nums[-1])
        # skip pure account group rows without detail if name is too short? keep all with price
        if price is None:
            continue
        # filter subaccount headers like "10.01"
        if re.match(r"^10(\.\d+)?$", name):
            continue
        items.append(
            {
                "name": name,
                "base": normalize_name(name),
                "price": round(price, 2),
                "qty": 1.0,
                "source": path.name,
                "account": "10",
            }
        )
    # dedupe by base
    by = {}
    for it in items:
        b = it["base"]
        if b not in by or (it["price"] or 0) > (by[b]["price"] or 0):
            by[b] = it
    return list(by.values())


def load_crm(ssh) -> list[dict]:
    raw = ssh_psql(
        ssh,
        r"""
COPY (
  SELECT 'equipment', id::text, name, coalesce(attrs->>'full_name',''), coalesce(attrs->>'osv01_name','')
  FROM equipment WHERE deleted_at IS NULL AND coalesce(is_active,true)
  UNION ALL
  SELECT 'product', id::text, name, '', ''
  FROM products WHERE deleted_at IS NULL
) TO STDOUT WITH (FORMAT text, DELIMITER E'\t', NULL '')
""",
        "crm",
    )
    items = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        kind, eid, name = parts[0], parts[1], parts[2]
        full = parts[3] if len(parts) > 3 else ""
        osv = parts[4] if len(parts) > 4 else ""
        bases = {normalize_name(name)}
        if full:
            bases.add(normalize_name(full))
        if osv:
            bases.add(normalize_name(osv))
        items.append({"kind": kind, "id": int(eid), "name": name, "bases": bases})
    return items


def best_hit(base: str, crm: list[dict], index: dict[str, list[dict]]) -> tuple[float, dict | None]:
    # token index candidates
    toks = set(re.findall(r"[a-zа-я0-9]{4,}", base))
    cands = []
    seen = set()
    for t in toks:
        for eq in index.get(t, []):
            if eq["id"] in seen:
                continue
            seen.add(eq["id"])
            cands.append(eq)
    if not cands:
        cands = crm
    best_s, best = 0.0, None
    for eq in cands:
        for b in eq["bases"]:
            if not b:
                continue
            if base == b:
                return 1.0, eq
            if len(base) >= 12 and (base in b or b in base):
                s = 0.92
            else:
                s = SequenceMatcher(None, base, b).ratio()
            if s > best_s:
                best_s, best = s, eq
    return best_s, best


def build_index(crm: list[dict]) -> dict[str, list[dict]]:
    idx = defaultdict(list)
    for eq in crm:
        for b in eq["bases"]:
            for t in set(re.findall(r"[a-zа-я0-9]{4,}", b)):
                idx[t].append(eq)
    return idx


def match_list(items: list[dict], crm: list[dict], index: dict, threshold: float = 0.78):
    missing = []
    matched = []
    weak = []
    for it in items:
        score, hit = best_hit(it["base"], crm, index)
        if hit and score >= threshold:
            matched.append({**it, "score": round(score, 3), "crm_id": hit["id"], "crm_name": hit["name"], "crm_kind": hit["kind"]})
        elif hit and score >= 0.62:
            weak.append({**it, "score": round(score, 3), "crm_id": hit["id"], "crm_name": hit["name"], "crm_kind": hit["kind"]})
            missing.append(it)  # treat weak as not confidently entered
        else:
            missing.append(it)
    return matched, missing, weak


def main() -> int:
    files = {
        "mc04": FOLDER / "Оборотно-сальдовая ведомость по счету МЦ.04 за 3 квартал 2025 г..xlsx",
        "os01_q3": FOLDER / "Оборотно-сальдовая ведомость по счету 01.01 за 3 квартал 2025 г..xlsx",
        "os10_a": FOLDER / "Оборотно-сальдовая ведомость по счету 10 за 01.01.2024 - 12.08.2024.xls",
        "os10_b": FOLDER / "Оборотно-сальдовая ведомость по счету 10 за 9 месяцев 2024 г..xls",
    }

    mc04 = parse_mc04(files["mc04"])
    os01 = parse_osv01_xlsx(files["os01_q3"])
    os10a = parse_osv10_xls(files["os10_a"])
    os10b = parse_osv10_xls(files["os10_b"])
    # merge 10: prefer newer 9 months file as primary, union by base
    os10_by = {x["base"]: x for x in os10a}
    for x in os10b:
        os10_by[x["base"]] = x
    os10 = list(os10_by.values())

    print(f"МЦ.04 items: {len(mc04)}")
    print(f"01.01 Q3 2025 items: {len(os01)}")
    print(f"10 merged items: {len(os10)}")

    ssh = ssh_connect()
    try:
        crm = load_crm(ssh)
        print(f"CRM names: {len(crm)}")
        index = build_index(crm)

        report = {"files": {k: str(v) for k, v in files.items()}, "accounts": {}}

        for key, items, title in (
            ("MC04", mc04, "МЦ.04 инвентарь в эксплуатации"),
            ("01_01", os01, "01.01 ОС Q3 2025"),
            ("10", os10, "Счёт 10 материалы"),
        ):
            matched, missing, weak = match_list(items, crm, index)
            report["accounts"][key] = {
                "title": title,
                "total": len(items),
                "matched": len(matched),
                "missing": len(missing),
                "weak": len(weak),
                "missing_rows": [
                    {
                        "name": m["name"],
                        "price": m["price"],
                        "qty": m.get("qty"),
                        "source": m["source"],
                    }
                    for m in sorted(missing, key=lambda x: (-(x["price"] or 0), x["name"]))
                ],
                "missing_top20": [
                    f"{m['name']} | qty={m.get('qty')} | {m['price']}"
                    for m in sorted(missing, key=lambda x: (-(x["price"] or 0), x["name"]))[:20]
                ],
            }
            print(f"{key}: total={len(items)} matched={len(matched)} missing={len(missing)} weak={weak and len(weak)}")

        OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

        lines = [
            "# Аудит папки ОСВ vs CRM",
            "",
            f"- МЦ.04: **{report['accounts']['MC04']['total']}** позиций, нет в CRM: **{report['accounts']['MC04']['missing']}**",
            f"- 01.01 Q3 2025: **{report['accounts']['01_01']['total']}**, нет в CRM: **{report['accounts']['01_01']['missing']}**",
            f"- Счёт 10: **{report['accounts']['10']['total']}**, нет в CRM: **{report['accounts']['10']['missing']}**",
            "",
        ]
        for key in ("MC04", "01_01", "10"):
            acc = report["accounts"][key]
            lines.append(f"## {acc['title']} — нет в CRM ({acc['missing']})")
            for row in acc["missing_rows"][:40]:
                q = row.get("qty")
                p = row.get("price")
                lines.append(f"- {row['name']} — qty={q}, {p} ₽")
            if acc["missing"] > 40:
                lines.append(f"- … и ещё {acc['missing']-40}")
            lines.append("")
        OUT_MD.write_text("\n".join(lines), encoding="utf-8")
        print(f"Wrote {OUT}")
        print(f"Wrote {OUT_MD}")
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
