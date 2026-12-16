#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Привязка чистых PDF-паспортов к карточкам CRM на проде.

  python tools/passport_attach_batch.py --dry-run
  python tools/passport_attach_batch.py --apply --limit=40
"""
from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import re
import sys
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from osv01_vs_equipment_reconcile import (  # noqa: E402
    normalize_name,
    ssh_connect,
    ssh_psql,
    sql_literal,
)

PASSPORT_ROOT = Path(r"D:\СРМ\Паспорта на оборудование")
MANIFOLD_EXTRACT = (
    Path(__file__).resolve().parents[1]
    / "tests"
    / "reports"
    / "_passport_extract_manifold"
)
REPORTS = Path(__file__).resolve().parents[1] / "tests" / "reports"
YEAR_MAP = {
    "2018": "1. Оборудование 2018",
    "2019": "2. Оборудование 2019",
    "2020": "3. Оборудование 2020",
    "2021": "4. Оборудование 2021",
    "2022": "5. Оборудование 2022",
    "2023": "6. Оборудование 2023",
    "2024": "7. Оборудование 2024",
    "2025": "8. Оборудование 2025",
    "2026": "9. Оборудование 2026",
    "Архив": "Архив",
}

NOISE = re.compile(
    r"(?ix)^(гарантийн|сертификат|декларац|инструкция|акт\b|рэ\b|скан|"
    r"img_|whatsapp|photo|dsc_|фотк|документы|штатное|справка|накс|"
    r"свидетельство|протокол|копия|~$)"
)


def resolve_abs(year_folder: str, rel: str) -> Path | None:
    y = str(year_folder or "")
    folder = YEAR_MAP.get(y)
    if not folder:
        # full folder name already?
        if (PASSPORT_ROOT / y).is_dir():
            folder = y
        elif y.isdigit() is False and "Оборудование" in y:
            folder = y
        else:
            folder = None
    if folder:
        p = PASSPORT_ROOT / folder / rel
        if p.is_file():
            return p
        # sometimes rel already includes folder
        p2 = PASSPORT_ROOT / rel
        if p2.is_file():
            return p2
    # archive root
    p3 = PASSPORT_ROOT / "Архив" / rel
    if p3.is_file():
        return p3
    return None


def collect_candidates() -> list[dict]:
    out = []
    for f in sorted(REPORTS.glob("PASSPORT-CATALOG-*.json")):
        if "MANIFOLD" in f.name:
            continue
        d = json.loads(f.read_text(encoding="utf-8"))
        for it in d.get("files") or []:
            ext = str(it.get("ext") or "").lower().lstrip(".")
            if ext not in ("pdf", "jpg", "jpeg", "png", "doc", "docx"):
                continue
            guessed = it.get("guessed_equipment_name") or Path(it.get("filename") or "").stem
            name = re.sub(
                r"(?i)\b(паспорт(а|ы|ов)?|скан|копия)\b",
                " ",
                str(guessed),
            )
            name = re.sub(r"\s+", " ", name).strip(" .-_")
            if len(name) < 5 or NOISE.search(name):
                continue
            # prefer model-like from filename if guessed too generic
            stem = Path(it.get("filename") or "").stem
            if name.lower() in ("баллон", "насос", "вентиль", "фильтр") and len(stem) > len(name):
                name = re.sub(r"(?i)\bпаспорт\b", " ", stem)
                name = re.sub(r"\s+", " ", name).strip(" .-_")
            year = it.get("year_folder") or ""
            rel = it.get("relative_path") or it.get("filename")
            abs_path = resolve_abs(year, rel)
            if not abs_path and "Архив" in f.name:
                abs_path = PASSPORT_ROOT / "Архив" / rel
                if not abs_path.is_file():
                    abs_path = None
            if not abs_path:
                continue
            out.append(
                {
                    "name": name,
                    "base": normalize_name(name),
                    "abs": str(abs_path),
                    "filename": abs_path.name,
                    "ext": ext,
                    "size": abs_path.stat().st_size,
                    "source_catalog": f.name,
                }
            )

    # manifold LNK pdfs
    if MANIFOLD_EXTRACT.is_dir():
        for p in MANIFOLD_EXTRACT.rglob("*"):
            if not p.is_file():
                continue
            ext = p.suffix.lower().lstrip(".")
            if ext not in ("pdf", "jpg", "jpeg", "png"):
                continue
            # skip НАКС / people docs
            low = p.name.lower()
            if any(x in low for x in ("накс", "удостовер", "аттестац", "сварщик", "тапенов")):
                continue
            name = re.sub(r"(?i)\b(паспорт|калибровк\w*|скан)\b", " ", p.stem)
            name = re.sub(r"\s+", " ", name).strip(" .-_")
            if len(name) < 4 or NOISE.search(name):
                continue
            out.append(
                {
                    "name": name,
                    "base": normalize_name(name),
                    "abs": str(p),
                    "filename": p.name,
                    "ext": ext,
                    "size": p.stat().st_size,
                    "source_catalog": "manifold_extract",
                }
            )
    return out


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
  FROM products WHERE deleted_at IS NULL AND market_card_key IS NOT NULL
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
        items.append(
            {
                "kind": p[0],
                "id": int(p[1]),
                "name": p[2],
                "key": p[3] or None,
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
        return 0.92
    ta = set(re.findall(r"[a-zа-я0-9]{3,}", a))
    tb = set(re.findall(r"[a-zа-я0-9]{3,}", b))
    jac = len(ta & tb) / len(ta | tb) if ta and tb else 0
    return 0.5 * SequenceMatcher(None, a, b).ratio() + 0.5 * jac


def best_match(base: str, crm, index) -> tuple[float, dict | None]:
    toks = set(re.findall(r"[a-zа-я0-9]{4,}", base))
    cands = []
    seen = set()
    for t in toks:
        for c in index.get(t, []):
            if (c["kind"], c["id"]) in seen:
                continue
            seen.add((c["kind"], c["id"]))
            cands.append(c)
    if not cands:
        return 0.0, None
    best_s, best = 0.0, None
    for c in cands:
        for b in c["bases"]:
            s = score(base, b)
            if s > best_s:
                best_s, best = s, c
    return best_s, best


def _psql(ssh, sql: str, tag: str = "q") -> str:
    """Уникальный SQL-файл на каждый вызов — без гонок rm -f /tmp/osv01_*.sql."""
    import uuid

    remote = f"/tmp/pp_{tag}_{uuid.uuid4().hex[:10]}.sql"
    data = sql if isinstance(sql, str) else str(sql)
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "wb") as f:
            f.write(data.encode("utf-8"))
            f.flush()
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -tA -f {remote}; ec=$?; rm -f {remote}; exit $ec",
        timeout=180,
    )
    text = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace").strip()
    if e and "NOTICE" not in e:
        sys.stderr.write(f"[{tag}] STDERR: {e[:800]}\n")
    return text


def ensure_archetype(ssh, key: str, title: str):
    _psql(
        ssh,
        f"""
INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
VALUES ({sql_literal(key)}, {sql_literal(title[:200])}, {sql_literal(title[:240])}, 'ready', NOW())
ON CONFLICT (key) DO UPDATE SET updated_at=NOW();
""",
        "arch",
    )


def remote_upload_and_insert(ssh, local: Path, meta: dict) -> str:
    """Copy file to prod uploads and INSERT market_passports. Returns id or error."""
    key = meta["market_card_key"]
    # ASCII-only key segments for remote paths
    key_safe = re.sub(r"[^a-zA-Z0-9_.-]+", "_", key)[:80] or "misc"
    digest = hashlib.sha1(
        local.read_bytes()[:65536] + str(local.stat().st_size).encode()
    ).hexdigest()[:12]
    ext = local.suffix.lower() or ".bin"
    if not re.match(r"^\.[a-z0-9]{1,8}$", ext):
        ext = ".bin"
    remote_dir = f"/var/www/asgard-crm/uploads/equipment-passports/{key_safe}"
    remote_name = f"{digest}{ext}"
    remote_path = f"{remote_dir}/{remote_name}"
    stored = f"equipment-passports/{key_safe}/{remote_name}"
    source_ref = hashlib.sha1(str(local).encode("utf-8")).hexdigest()

    _, o_m, e_m = ssh.exec_command(f'mkdir -p "{remote_dir}"', timeout=30)
    o_m.read()
    e_m.read()
    with ssh.open_sftp() as sftp:
        sftp.put(str(local), remote_path)

    mime = mimetypes.guess_type(local.name)[0] or "application/octet-stream"
    eq_id = meta.get("equipment_id")
    prod_id = meta.get("product_id")
    info = meta.get("passport_info") or meta.get("name")
    exists = _psql(
        ssh,
        f"""
SELECT id::text FROM market_passports
WHERE market_card_key={sql_literal(key)}
  AND (source_path={sql_literal(source_ref)} OR file_path={sql_literal(stored)})
LIMIT 1;
""",
        "ex",
    ).strip()
    if exists:
        return f"skip:{exists}"

    out = _psql(
        ssh,
        f"""
INSERT INTO market_passports(
  market_card_key, equipment_id, product_id,
  passport_number, passport_info, file_path, file_name,
  mime_type, file_size, source_path, doc_kind, created_at, updated_at
) VALUES (
  {sql_literal(key)},
  {eq_id if eq_id else 'NULL'},
  {prod_id if prod_id else 'NULL'},
  NULL,
  {sql_literal(str(info)[:2000])},
  {sql_literal(stored)},
  {sql_literal(local.name)},
  {sql_literal(mime)},
  {local.stat().st_size},
  {sql_literal(source_ref)},
  'passport', NOW(), NOW()
) RETURNING id::text;
UPDATE market_card_archetypes SET
  passport_count = (SELECT count(*)::int FROM market_passports p WHERE p.market_card_key={sql_literal(key)}),
  updated_at=NOW()
WHERE key={sql_literal(key)};
""",
        "ins",
    )
    line = out.strip().splitlines()[0] if out.strip() else ""
    if not line or not line.isdigit():
        raise RuntimeError(f"insert failed: {out!r}")
    return line


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--limit", type=int, default=50)
    ap.add_argument("--min-score", type=float, default=0.78)
    args = ap.parse_args()
    if not args.apply:
        args.dry_run = True

    cands = collect_candidates()
    print(f"candidates with abs path: {len(cands)}")
    ssh = ssh_connect()
    try:
        crm = load_crm(ssh)
        index = defaultdict(list)
        for c in crm:
            for b in c["bases"]:
                for t in set(re.findall(r"[a-zа-я0-9]{4,}", b)):
                    index[t].append(c)

        matched = []
        for c in cands:
            s, hit = best_match(c["base"], crm, index)
            key = (hit or {}).get("key") or ""
            if (
                hit
                and s >= args.min_score
                and key
                and not key.startswith("fallback_")
                and "/фото" not in c["abs"].lower().replace("\\", "/")
                and "\\фото" not in c["abs"].lower()
            ):
                matched.append({**c, "score": round(s, 3), "crm": hit})
        # dedupe by abs path keep best score
        by_abs = {}
        for m in matched:
            a = m["abs"]
            if a not in by_abs or m["score"] > by_abs[a]["score"]:
                by_abs[a] = m
        matched = sorted(by_abs.values(), key=lambda x: -x["score"])
        print(f"matched with card key: {len(matched)}")

        plan = matched[: args.limit]
        report = {
            "candidates": len(cands),
            "matched": len(matched),
            "plan": [
                {
                    "file": p["abs"],
                    "name": p["name"],
                    "score": p["score"],
                    "crm_name": p["crm"]["name"],
                    "key": p["crm"]["key"],
                    "kind": p["crm"]["kind"],
                    "id": p["crm"]["id"],
                }
                for p in plan
            ],
        }
        outp = REPORTS / "PASSPORT-ATTACH-PLAN.json"
        outp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"Wrote {outp} plan={len(plan)}")
        for p in plan[:10]:
            print(f"  {p['score']:.2f} | {p['name'][:40]} → {p['crm']['name'][:40]}")

        if args.dry_run and not args.apply:
            print("Dry-run only")
            return 0

        ok = skip = fail = 0
        for p in plan:
            local = Path(p["abs"])
            key = p["crm"]["key"]
            ensure_archetype(ssh, key, p["crm"]["name"])
            meta = {
                "market_card_key": key,
                "equipment_id": p["crm"]["id"] if p["crm"]["kind"] == "equipment" else None,
                "product_id": p["crm"]["id"] if p["crm"]["kind"] == "product" else None,
                "name": p["name"],
                "passport_info": f"{p['name']} (автопривязка из {p['filename']})",
            }
            try:
                res = remote_upload_and_insert(ssh, local, meta)
                if str(res).startswith("skip:"):
                    skip += 1
                else:
                    ok += 1
                    print("OK", res, p["name"][:50])
            except Exception as e:
                fail += 1
                print("FAIL", p["name"][:40], e)
        print(json.dumps({"ok": ok, "skip": skip, "fail": fail}, ensure_ascii=False))
        print(
            "passport rows:",
            ssh_psql(ssh, "SELECT count(*)::text FROM market_passports;", "cnt"),
        )
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
