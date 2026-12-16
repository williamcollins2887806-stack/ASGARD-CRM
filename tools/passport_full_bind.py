#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Полная привязка ВСЕХ чистых паспортов к карточкам CRM.

Алгоритм на каждый файл:
  1) матч к equipment/product с market_card_key (score>=порог)
  2) иначе — создать equipment + archetype
  3) залить файл на прод и INSERT market_passports

  python tools/passport_full_bind.py --plan
  python tools/passport_full_bind.py --apply --batch=30
  python tools/passport_full_bind.py --apply --batch=30 --offset=30
"""
from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import re
import sys
import tarfile
import tempfile
import time
import uuid
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))

from osv01_vs_equipment_reconcile import (  # noqa: E402
    normalize_name,
    sql_literal,
    ssh_connect,
)
from passport_attach_batch import (  # noqa: E402
    NOISE,
    PASSPORT_ROOT,
    YEAR_MAP,
    collect_candidates,
    resolve_abs,
)

REPORTS = Path(__file__).resolve().parents[1] / "tests" / "reports"
PLAN_PATH = REPORTS / "PASSPORT-FULL-BIND-PLAN.json"
STATE_PATH = REPORTS / "PASSPORT-FULL-BIND-STATE.json"


def log(msg: str) -> None:
    print(msg, flush=True)


def psql(ssh, sql: str, tag: str = "q") -> tuple[str, str]:
    remote = f"/tmp/ppb_{tag}_{uuid.uuid4().hex[:8]}.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "wb") as f:
            f.write(sql.encode("utf-8"))
            f.flush()
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -tA -f {remote}; "
        f"ec=$?; rm -f {remote}; exit $ec",
        timeout=180,
    )
    return out.read().decode("utf-8", "replace"), err.read().decode("utf-8", "replace")


def score(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    if len(a) >= 10 and (a in b or b in a):
        return 0.92
    ta = set(re.findall(r"[a-zа-я0-9]{3,}", a))
    tb = set(re.findall(r"[a-zа-я0-9]{3,}", b))
    jac = len(ta & tb) / len(ta | tb) if ta and tb else 0.0
    return 0.5 * SequenceMatcher(None, a, b).ratio() + 0.5 * jac


def load_crm(ssh):
    sql = r"""
COPY (
  SELECT 'equipment', id::text, name, coalesce(market_card_key,''),
         coalesce(attrs->>'full_name', attrs->>'osv_name', attrs->>'osv01_name','')
  FROM equipment WHERE deleted_at IS NULL AND coalesce(is_active,true)
  UNION ALL
  SELECT 'product', id::text, name, coalesce(market_card_key,''), ''
  FROM products WHERE deleted_at IS NULL
) TO STDOUT WITH (FORMAT text, DELIMITER E'\t', NULL '')
"""
    out, err = psql(ssh, sql, "crm")
    if err and "ERROR" in err:
        raise RuntimeError(err[:500])
    items = []
    for line in out.splitlines():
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
                "key": p[3] or None,
                "bases": {b for b in bases if b},
            }
        )
    return items


def build_index(crm):
    idx = defaultdict(list)
    for c in crm:
        for b in c["bases"]:
            for t in set(re.findall(r"[a-zа-я0-9]{4,}", b)):
                idx[t].append(c)
    return idx


def best_match(base: str, index, min_score: float):
    toks = set(re.findall(r"[a-zа-я0-9]{4,}", base))
    cands = []
    seen = set()
    for t in toks:
        for c in index.get(t, []):
            k = (c["kind"], c["id"])
            if k in seen:
                continue
            seen.add(k)
            cands.append(c)
    best_s, best = 0.0, None
    for c in cands:
        for b in c["bases"]:
            s = score(base, b)
            if s > best_s:
                best_s, best = s, c
    if best and best_s >= min_score:
        return best_s, best
    return best_s, None


def make_key(name: str) -> str:
    dig = hashlib.sha1(normalize_name(name).encode("utf-8")).hexdigest()[:16]
    return f"pass_{dig}"


def short_name(name: str) -> str:
    s = re.sub(r"\s+", " ", str(name or "").strip())
    if len(s) <= 72:
        return s
    cut = s[:72]
    sp = cut.rfind(" ")
    return (cut[:sp] if sp > 40 else cut).rstrip(" ,;.-")


def load_state() -> dict:
    if STATE_PATH.exists():
        return json.loads(STATE_PATH.read_text(encoding="utf-8"))
    return {"done": {}, "created_keys": {}, "errors": []}


def save_state(st: dict) -> None:
    STATE_PATH.write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding="utf-8")


def build_plan(ssh, min_score: float) -> dict:
    log("collect candidates…")
    cands = collect_candidates()
    # unique by abs path
    by_abs = {}
    for c in cands:
        by_abs[c["abs"]] = c
    cands = list(by_abs.values())
    log(f"unique files: {len(cands)}")

    log("load CRM…")
    crm = load_crm(ssh)
    index = build_index(crm)
    log(f"crm items: {len(crm)}")

    def display_name(c: dict) -> str:
        """Имя для карточки: из файла, иначе из родительской папки."""
        n = (c.get("name") or "").strip()
        weak = (
            len(n) < 4
            or re.fullmatch(r"[a-zа-я]?\s*\d{3,}", n, re.I)
            or n.lower() in {"фото", "скан", "image", "img", "doc", "pdf"}
            or re.search(r"(?i)фотк|сканы|документы на", n)
        )
        if not weak:
            return n
        parent = Path(c["abs"]).parent.name
        parent = re.sub(r"(?i)\b(паспорт|скан|фото|копия)\b", " ", parent)
        parent = re.sub(r"\s+", " ", parent).strip(" .-_")
        return parent or n or Path(c["abs"]).stem

    rows = []
    matched = created_needed = 0
    for i, c in enumerate(cands, 1):
        if i % 100 == 0:
            log(f"  match {i}/{len(cands)}")
        label = display_name(c)
        base = normalize_name(label)
        s, hit = best_match(base, index, min_score)
        if not hit and base != c["base"]:
            s2, hit2 = best_match(c["base"], index, min_score)
            if hit2 and s2 > s:
                s, hit = s2, hit2
                label = c["name"]

        if hit and hit.get("key") and not str(hit["key"]).startswith("fallback_"):
            action = "attach"
            key = hit["key"]
            matched += 1
            crm_id = hit["id"]
            crm_kind = hit["kind"]
            crm_name = hit["name"]
        elif hit and hit.get("key") and str(hit["key"]).startswith("fallback_"):
            action = "rekey_attach"
            key = make_key(hit["name"] or label)
            matched += 1
            crm_id = hit["id"]
            crm_kind = hit["kind"]
            crm_name = hit["name"]
        elif hit and not hit.get("key"):
            action = "setkey_attach"
            key = make_key(hit["name"] or label)
            matched += 1
            crm_id = hit["id"]
            crm_kind = hit["kind"]
            crm_name = hit["name"]
        else:
            action = "create_attach"
            key = make_key(label)
            created_needed += 1
            crm_id = None
            crm_kind = "equipment"
            crm_name = short_name(label)

        rows.append(
            {
                "abs": c["abs"],
                "name": label,
                "filename": c["filename"],
                "size": c["size"],
                "action": action,
                "score": round(s, 3) if hit else 0,
                "market_card_key": key,
                "crm_id": crm_id,
                "crm_kind": crm_kind,
                "crm_name": crm_name,
                "source_hash": hashlib.sha1(c["abs"].encode("utf-8")).hexdigest(),
            }
        )

    plan = {
        "at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "total": len(rows),
        "matched_existing": matched,
        "create_needed": created_needed,
        "min_score": min_score,
        "rows": rows,
    }
    PLAN_PATH.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
    log(f"PLAN total={len(rows)} matched={matched} create={created_needed} → {PLAN_PATH}")
    return plan


def ensure_card(ssh, row: dict, state: dict) -> dict:
    """Вернуть {key, equipment_id, product_id}."""
    key = row["market_card_key"]
    action = row["action"]
    if action == "attach" and row["crm_id"]:
        return {
            "key": key,
            "equipment_id": row["crm_id"] if row["crm_kind"] == "equipment" else None,
            "product_id": row["crm_id"] if row["crm_kind"] == "product" else None,
        }

    # archetype
    title = short_name(row["crm_name"] or row["name"])
    out, err = psql(
        ssh,
        f"""
INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
VALUES ({sql_literal(key)}, {sql_literal(title)}, {sql_literal(row['name'][:240])}, 'ready', NOW())
ON CONFLICT (key) DO UPDATE SET title=EXCLUDED.title, updated_at=NOW();
""",
        "arch",
    )
    if err and "ERROR" in err:
        raise RuntimeError(f"archetype: {err[:300]}")

    if action in ("rekey_attach", "setkey_attach") and row["crm_id"] and row["crm_kind"] == "equipment":
        out, err = psql(
            ssh,
            f"""
UPDATE equipment SET market_card_key={sql_literal(key)}, updated_at=NOW()
WHERE id={int(row['crm_id'])}
  AND (market_card_key IS NULL OR btrim(market_card_key)='' OR market_card_key LIKE 'fallback_%');
SELECT {int(row['crm_id'])}::text;
""",
            "rekey",
        )
        if err and "ERROR" in err:
            raise RuntimeError(f"rekey: {err[:300]}")
        return {"key": key, "equipment_id": int(row["crm_id"]), "product_id": None}

    if action in ("rekey_attach", "setkey_attach") and row["crm_id"] and row["crm_kind"] == "product":
        out, err = psql(
            ssh,
            f"""
UPDATE products SET market_card_key={sql_literal(key)}, updated_at=NOW()
WHERE id={int(row['crm_id'])}
  AND (market_card_key IS NULL OR btrim(market_card_key)='' OR market_card_key LIKE 'fallback_%');
SELECT {int(row['crm_id'])}::text;
""",
            "rekeyp",
        )
        return {"key": key, "equipment_id": None, "product_id": int(row["crm_id"])}

    # create new equipment
    if key in state.get("created_keys", {}):
        return {
            "key": key,
            "equipment_id": state["created_keys"][key],
            "product_id": None,
        }

    inv = "PASS-" + uuid.uuid4().hex[:10].upper()
    desc = (
        f"{title} — карточка создана под скан паспорта. "
        f"Полное имя файла/позиции: {row['name']}."
    )
    attrs = json.dumps(
        {
            "passport_import": True,
            "full_name": row["name"],
            "short_name": title,
            "description_ai": desc,
            "desc_source": "passport_bind",
        },
        ensure_ascii=False,
    ).replace("'", "''")

    note = f"Создано для паспорта: {row['filename']}"
    out, err = psql(
        ssh,
        f"""
WITH actor AS (
  SELECT id FROM users WHERE role='ADMIN' AND coalesce(is_active,true) ORDER BY id LIMIT 1
), wh AS (
  SELECT id FROM warehouses WHERE is_main IS TRUE LIMIT 1
), q AS (
  SELECT gen_random_uuid() AS qr
), ins AS (
  INSERT INTO equipment (
    name, inventory_number, qr_uuid, qr_code, quantity, unit,
    status, warehouse_id, condition, notes, attrs, market_card_key,
    created_by, created_at, updated_at
  )
  SELECT
    {sql_literal(title)}, {sql_literal(inv)}, q.qr, q.qr::text, 1, 'шт',
    'on_warehouse', (SELECT id FROM wh), 'good',
    {sql_literal(note)},
    '{attrs}'::jsonb, {sql_literal(key)},
    (SELECT id FROM actor), NOW(), NOW()
  FROM q
  RETURNING id
)
SELECT id::text FROM ins;
""",
        "create",
    )
    if err and "ERROR" in err:
        raise RuntimeError(f"create: {err[:400]}")
    eid = None
    for line in (out or "").splitlines():
        if line.strip().isdigit():
            eid = line.strip()
            break
    if not eid:
        out2, err2 = psql(
            ssh,
            f"""
SELECT id::text FROM equipment
WHERE market_card_key={sql_literal(key)} AND deleted_at IS NULL
ORDER BY id DESC LIMIT 1;
""",
            "find",
        )
        eid = (out2 or "").strip().splitlines()[0] if out2.strip() else None
        if not eid:
            raise RuntimeError(f"create failed: out={out!r} err={err!r} err2={err2!r}")
    state.setdefault("created_keys", {})[key] = int(eid)
    return {"key": key, "equipment_id": int(eid), "product_id": None}


def attach_one(ssh, row: dict, card: dict, state: dict) -> str:
    src_hash = row["source_hash"]
    if src_hash in state.get("done", {}):
        return f"skip:{state['done'][src_hash]}"

    local = Path(row["abs"])
    if not local.is_file():
        raise FileNotFoundError(row["abs"])

    key = card["key"]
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

    _, o, e = ssh.exec_command(f'mkdir -p "{remote_dir}"', timeout=30)
    o.read()
    e.read()
    with ssh.open_sftp() as sftp:
        sftp.put(str(local), remote_path)

    mime = mimetypes.guess_type(local.name)[0] or "application/octet-stream"
    eq_id = card.get("equipment_id")
    prod_id = card.get("product_id")
    info = f"{row['name']} ← {row['filename']}"

    out, err = psql(
        ssh,
        f"""
INSERT INTO market_passports(
  market_card_key, equipment_id, product_id,
  passport_number, passport_info, file_path, file_name,
  mime_type, file_size, source_path, doc_kind, created_at, updated_at
)
SELECT
  {sql_literal(key)},
  {eq_id if eq_id else 'NULL'},
  {prod_id if prod_id else 'NULL'},
  NULL,
  {sql_literal(info[:2000])},
  {sql_literal(stored)},
  {sql_literal(local.name)},
  {sql_literal(mime)},
  {local.stat().st_size},
  {sql_literal(src_hash)},
  'passport', NOW(), NOW()
WHERE NOT EXISTS (
  SELECT 1 FROM market_passports
  WHERE source_path={sql_literal(src_hash)} OR file_path={sql_literal(stored)}
)
RETURNING id::text;

UPDATE market_card_archetypes SET
  passport_count = (SELECT count(*)::int FROM market_passports p WHERE p.market_card_key={sql_literal(key)}),
  updated_at = NOW()
WHERE key={sql_literal(key)};
""",
        "ins",
    )
    if err and "ERROR" in err:
        raise RuntimeError(err[:400])
    pid = None
    for line in (out or "").splitlines():
        line = line.strip()
        if line.isdigit():
            pid = line
            break
    if not pid:
        # already existed
        out2, _ = psql(
            ssh,
            f"SELECT id::text FROM market_passports WHERE source_path={sql_literal(src_hash)} LIMIT 1;",
            "ex",
        )
        pid = (out2 or "").strip().splitlines()[0] if out2.strip() else "dup"
    state.setdefault("done", {})[src_hash] = pid
    return pid


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--batch", type=int, default=40)
    ap.add_argument("--offset", type=int, default=0)
    ap.add_argument("--min-score", type=float, default=0.72)
    ap.add_argument("--rebuild-plan", action="store_true")
    args = ap.parse_args()

    ssh = ssh_connect()
    try:
        if args.plan or args.rebuild_plan or not PLAN_PATH.exists():
            plan = build_plan(ssh, args.min_score)
            if args.plan and not args.apply:
                return 0
        else:
            plan = json.loads(PLAN_PATH.read_text(encoding="utf-8"))
            log(f"loaded plan total={plan['total']}")

        if not args.apply:
            log("add --apply to bind")
            return 0

        state = load_state()
        rows = plan["rows"][args.offset : args.offset + args.batch]
        log(f"apply offset={args.offset} batch={len(rows)} already_done={len(state.get('done', {}))}")

        ok = skip = fail = created = 0
        for i, row in enumerate(rows, 1):
            h = row["source_hash"]
            if h in state.get("done", {}):
                skip += 1
                continue
            try:
                t0 = time.time()
                card = ensure_card(ssh, row, state)
                if row["action"] == "create_attach":
                    created += 1
                pid = attach_one(ssh, row, card, state)
                ok += 1
                log(
                    f"[{args.offset+i}/{plan['total']}] OK id={pid} "
                    f"{row['action']} {row['name'][:40]} → {card['key'][:24]} "
                    f"{time.time()-t0:.1f}s"
                )
                if (ok + skip) % 5 == 0:
                    save_state(state)
            except Exception as e:
                fail += 1
                state.setdefault("errors", []).append(
                    {"abs": row["abs"], "error": str(e)[:300]}
                )
                log(f"FAIL {row['name'][:40]}: {e}")
                save_state(state)

        save_state(state)
        out, _ = psql(ssh, "SELECT count(*)::text FROM market_passports;", "cnt")
        log(
            json.dumps(
                {
                    "ok": ok,
                    "skip": skip,
                    "fail": fail,
                    "created_this_batch": created,
                    "done_total": len(state.get("done", {})),
                    "passports_in_db": (out or "").strip(),
                    "next_offset": args.offset + args.batch,
                },
                ensure_ascii=False,
            )
        )
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
