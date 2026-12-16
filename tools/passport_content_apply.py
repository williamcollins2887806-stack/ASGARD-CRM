#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Применить RESULT волны: создать/привязать паспорт, описание, фото.

  python tools/passport_content_apply.py --wave 1 --dry-run
  python tools/passport_content_apply.py --wave 1 --apply
"""
from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import re
import sys
import time
import uuid
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
try:
    sys.stdout.reconfigure(line_buffering=True)
except Exception:
    pass
sys.path.insert(0, str(Path(__file__).resolve().parent))
from osv01_vs_equipment_reconcile import sql_literal, ssh_connect  # noqa: E402


def log(msg: str) -> None:
    print(msg, flush=True)

OUT = Path(__file__).resolve().parents[1] / "tests" / "reports" / "passport_content"
BATCH_DIR = OUT / "batches"
JOURNAL = OUT / "JOURNAL.json"


def psql(ssh, sql: str, tag: str = "q") -> tuple[str, str]:
    remote = f"/tmp/pca_{tag}_{uuid.uuid4().hex[:8]}.sql"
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


def make_key(title: str) -> str:
    dig = hashlib.sha1((title or "x").lower().encode("utf-8")).hexdigest()[:16]
    return f"pass_{dig}"


def short(s: str) -> str:
    s = re.sub(r"\s+", " ", (s or "").strip())
    return s if len(s) <= 72 else s[:69] + "…"


def load_results(wave: int) -> list[dict]:
    items = []
    for p in sorted(BATCH_DIR.glob(f"wave{wave:02d}-batch*-RESULT.json")):
        data = json.loads(p.read_text(encoding="utf-8"))
        for it in data.get("items") or []:
            it["_result_file"] = str(p)
            items.append(it)
    return items


def ensure_equipment(ssh, item: dict) -> dict:
    cm = item.get("crm_match") or {}
    ex = item.get("extracted") or {}
    if cm.get("in_crm") and cm.get("id") and cm.get("kind") == "equipment":
        key = cm.get("market_card_key") or make_key(cm.get("name") or (ex.get("title") if ex else "") or "")
        if not cm.get("market_card_key") or str(key).startswith("fallback_"):
            key = make_key(cm.get("name") or ex.get("model") or "eq")
            psql(
                ssh,
                f"""
INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
VALUES ({sql_literal(key)}, {sql_literal(short(cm.get('name') or key))}, {sql_literal((ex.get('title') or '')[:240])}, 'ready', NOW())
ON CONFLICT (key) DO UPDATE SET updated_at=NOW();
UPDATE equipment SET market_card_key={sql_literal(key)}, updated_at=NOW() WHERE id={int(cm['id'])};
""",
                "rekey",
            )
        return {"key": key, "equipment_id": int(cm["id"]), "product_id": None}

    if cm.get("in_crm") and cm.get("id") and cm.get("kind") == "product":
        key = cm.get("market_card_key") or make_key(cm.get("name") or "prod")
        return {"key": key, "equipment_id": None, "product_id": int(cm["id"])}

    title = short(ex.get("title") or ex.get("model") or Path(item.get("abs_renamed") or item.get("abs_original") or "x").stem)
    key = make_key(title + "|" + (ex.get("serial") or "") + "|" + (ex.get("model") or ""))

    # уже есть карточка с этим ключом / серийником — не плодить дубли
    find_sql = f"""
SELECT id::text FROM equipment
WHERE deleted_at IS NULL AND coalesce(is_active,true)
  AND (
    market_card_key = {sql_literal(key)}
    OR (
      {sql_literal(ex.get('serial'))} IS NOT NULL
      AND btrim(coalesce(serial_number,'')) <> ''
      AND lower(btrim(serial_number)) = lower(btrim({sql_literal(ex.get('serial'))}))
      AND (
        {sql_literal(ex.get('model'))} IS NULL
        OR lower(coalesce(model,'')) LIKE '%' || lower(btrim({sql_literal(ex.get('model'))})) || '%'
        OR lower(name) LIKE '%' || lower(btrim({sql_literal(ex.get('model'))})) || '%'
      )
    )
  )
ORDER BY id ASC
LIMIT 1;
"""
    fout, ferr = psql(ssh, find_sql, "find")
    if ferr and "ERROR" in ferr:
        raise RuntimeError(ferr[:400])
    existing = next((ln.strip() for ln in fout.splitlines() if ln.strip().isdigit()), None)
    if existing:
        psql(
            ssh,
            f"""
INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
VALUES ({sql_literal(key)}, {sql_literal(title)}, {sql_literal(title)}, 'ready', NOW())
ON CONFLICT (key) DO UPDATE SET updated_at=NOW();
UPDATE equipment SET market_card_key=coalesce(market_card_key, {sql_literal(key)}), updated_at=NOW()
WHERE id={int(existing)};
""",
            "reuse",
        )
        return {"key": key, "equipment_id": int(existing), "product_id": None}

    desc = item.get("suggested_description") or f"{title}. Данные из паспорта/документа."
    attrs = json.dumps(
        {
            "passport_content_import": True,
            "full_name": ex.get("title") or title,
            "description_ai": desc,
            "desc_source": "passport_content",
            "brand": ex.get("brand"),
            "model": ex.get("model"),
            "serial_from_passport": ex.get("serial"),
            "passport_number": ex.get("passport_number"),
        },
        ensure_ascii=False,
    ).replace("'", "''")
    inv = "PASS-" + uuid.uuid4().hex[:10].upper()
    out, err = psql(
        ssh,
        f"""
INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
VALUES ({sql_literal(key)}, {sql_literal(title)}, {sql_literal(title)}, 'ready', NOW())
ON CONFLICT (key) DO UPDATE SET updated_at=NOW();
WITH actor AS (SELECT id FROM users WHERE role='ADMIN' AND coalesce(is_active,true) ORDER BY id LIMIT 1),
     wh AS (SELECT id FROM warehouses WHERE is_main IS TRUE LIMIT 1),
     q AS (SELECT gen_random_uuid() AS qr),
     ins AS (
       INSERT INTO equipment(
         name, inventory_number, qr_uuid, qr_code, brand, model, serial_number,
         quantity, unit, status, warehouse_id, condition, notes, attrs, market_card_key,
         created_by, created_at, updated_at
       )
       SELECT {sql_literal(title)}, {sql_literal(inv)}, q.qr, q.qr::text,
              {sql_literal(ex.get('brand'))}, {sql_literal(ex.get('model'))}, {sql_literal(ex.get('serial'))},
              1, 'шт', 'on_warehouse', (SELECT id FROM wh), 'good',
              {sql_literal('Импорт по содержимому паспорта')}, '{attrs}'::jsonb, {sql_literal(key)},
              (SELECT id FROM actor), NOW(), NOW()
       FROM q RETURNING id
     )
SELECT id::text FROM ins;
""",
        "create",
    )
    if err and "ERROR" in err:
        raise RuntimeError(err[:400])
    eid = next((ln.strip() for ln in out.splitlines() if ln.strip().isdigit()), None)
    if not eid:
        raise RuntimeError(f"no id: {out!r}")
    return {"key": key, "equipment_id": int(eid), "product_id": None}


def attach_file(ssh, local: Path, card: dict, item: dict, as_photo: bool) -> str:
    if not local.is_file():
        raise FileNotFoundError(str(local))
    key = card["key"]
    key_safe = re.sub(r"[^a-zA-Z0-9_.-]+", "_", key)[:80] or "misc"
    digest = hashlib.sha1(local.read_bytes()[:65536] + str(local.stat().st_size).encode()).hexdigest()[:12]
    ext = local.suffix.lower() or ".bin"
    if as_photo:
        # photo on equipment
        if not card.get("equipment_id"):
            return "skip_photo_no_eq"
        remote_dir = f"/var/www/asgard-crm/uploads/equipment/{card['equipment_id']}"
        remote_name = f"{digest}{ext if ext in ('.jpg','.jpeg','.png','.webp') else '.jpg'}"
        remote_path = f"{remote_dir}/{remote_name}"
        url = f"/uploads/equipment/{card['equipment_id']}/{remote_name}"
        _, o, e = ssh.exec_command(f'mkdir -p "{remote_dir}"', timeout=30)
        o.read()
        e.read()
        with ssh.open_sftp() as sftp:
            sftp.put(str(local), remote_path)
        psql(
            ssh,
            f"""
UPDATE equipment SET photo_url={sql_literal(url)}, updated_at=NOW()
WHERE id={int(card['equipment_id'])}
  AND (photo_url IS NULL OR btrim(photo_url)='');
""",
            "photo",
        )
        return f"photo:{url}"

    remote_dir = f"/var/www/asgard-crm/uploads/equipment-passports/{key_safe}"
    remote_name = f"{digest}{ext}"
    remote_path = f"{remote_dir}/{remote_name}"
    stored = f"equipment-passports/{key_safe}/{remote_name}"
    src = hashlib.sha1(str(local).encode("utf-8")).hexdigest()
    _, o, e = ssh.exec_command(f'mkdir -p "{remote_dir}"', timeout=30)
    o.read()
    e.read()
    with ssh.open_sftp() as sftp:
        sftp.put(str(local), remote_path)
    mime = mimetypes.guess_type(local.name)[0] or "application/octet-stream"
    ex = item.get("extracted") or {}
    info = " | ".join(
        x
        for x in [
            ex.get("title"),
            ex.get("model"),
            f"s/n {ex.get('serial')}" if ex.get("serial") else None,
            f"пасп. {ex.get('passport_number')}" if ex.get("passport_number") else None,
        ]
        if x
    )
    out, err = psql(
        ssh,
        f"""
INSERT INTO market_passports(
  market_card_key, equipment_id, product_id, passport_number, passport_info,
  file_path, file_name, mime_type, file_size, source_path, doc_kind, created_at, updated_at
)
SELECT {sql_literal(key)},
       {card['equipment_id'] if card.get('equipment_id') else 'NULL'},
       {card['product_id'] if card.get('product_id') else 'NULL'},
       {sql_literal(ex.get('passport_number') or ex.get('serial'))},
       {sql_literal(info[:2000])},
       {sql_literal(stored)}, {sql_literal(local.name)}, {sql_literal(mime)},
       {local.stat().st_size}, {sql_literal(src)},
       {sql_literal(item.get('doc_kind') or 'passport')}, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM market_passports WHERE source_path={sql_literal(src)})
RETURNING id::text;
""",
        "ins",
    )
    if err and "ERROR" in err:
        raise RuntimeError(err[:400])
    pid = next((ln.strip() for ln in out.splitlines() if ln.strip().isdigit()), None)
    if not pid:
        out2, err2 = psql(
            ssh,
            f"SELECT id::text FROM market_passports WHERE source_path={sql_literal(src)} LIMIT 1;",
            "dup",
        )
        if err2 and "ERROR" in err2:
            raise RuntimeError(err2[:400])
        pid = next((ln.strip() for ln in out2.splitlines() if ln.strip().isdigit()), None) or "missing"
        # перепривязка к актуальной карточке, если паспорт уже был
        if pid != "missing" and card.get("equipment_id"):
            psql(
                ssh,
                f"""
UPDATE market_passports SET
  market_card_key={sql_literal(key)},
  equipment_id={int(card['equipment_id'])},
  updated_at=NOW()
WHERE id={int(pid)};
""",
                "rebind",
            )
            pid = f"rebind:{pid}"
    psql(
        ssh,
        f"""
UPDATE market_card_archetypes SET
  passport_count=(SELECT count(*)::int FROM market_passports p WHERE p.market_card_key={sql_literal(key)}),
  updated_at=NOW()
WHERE key={sql_literal(key)};
""",
        "pcnt",
    )
    # description update if suggested
    desc = item.get("suggested_description")
    if desc and card.get("equipment_id"):
        psql(
            ssh,
            f"""
UPDATE equipment SET
  attrs = COALESCE(attrs,'{{}}'::jsonb) || jsonb_build_object(
    'description_ai', {sql_literal(desc)}::text,
    'desc_source', 'passport_content',
    'passport_number', to_jsonb({sql_literal(ex.get('passport_number') or '')}::text)
  ),
  updated_at=NOW()
WHERE id={int(card['equipment_id'])}
  AND (attrs->>'description_ai' IS NULL OR btrim(attrs->>'description_ai')=''
       OR attrs->>'desc_source' IN ('template','local','passport_bind'));
""",
            "desc",
        )
    return pid


def save_journal(journal: dict) -> None:
    JOURNAL.write_text(json.dumps(journal, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--wave", type=int, default=1)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--limit", type=int, default=0, help="max items this run (0=all)")
    args = ap.parse_args()
    if not args.apply:
        args.dry_run = True

    items = load_results(args.wave)
    log(f"wave {args.wave}: {len(items)} result items")
    if not items:
        log("No RESULT files yet")
        return 0

    journal = json.loads(JOURNAL.read_text(encoding="utf-8")) if JOURNAL.exists() else {"entries": {}}
    ssh = None
    for attempt in range(1, 8):
        log(f"connecting ssh… attempt {attempt}")
        try:
            ssh = ssh_connect()
            log("ssh ok")
            break
        except Exception as e:
            log(f"ssh fail: {e}")
            time.sleep(min(90, 8 * attempt))
    if ssh is None:
        log("ssh unavailable")
        return 1
    try:
        ok = skip = fail = create = 0
        processed = 0
        for idx, it in enumerate(items, 1):
            action = it.get("action") or "skip"
            path = Path(it.get("abs_renamed") or it.get("abs_original") or "")
            key_abs = str(it.get("abs_original") or path)
            if key_abs in journal.get("entries", {}) and journal["entries"][key_abs].get("applied"):
                skip += 1
                continue
            if action == "skip":
                skip += 1
                journal.setdefault("entries", {})[key_abs] = {**it, "applied": False, "skip": True}
                continue
            if args.limit and processed >= args.limit:
                log(f"limit {args.limit} reached")
                break
            # если rename-путь пропал — пробуем original / соседние имена
            if not path.is_file():
                for cand in (
                    Path(it.get("abs_original") or ""),
                    Path(it.get("abs_renamed") or ""),
                ):
                    if cand.is_file():
                        path = cand
                        break
                if not path.is_file() and it.get("abs_original"):
                    parent = Path(it["abs_original"]).parent
                    stem_bits = [
                        (it.get("extracted") or {}).get("model"),
                        (it.get("extracted") or {}).get("serial"),
                        Path(it["abs_original"]).stem[:40],
                    ]
                    if parent.is_dir():
                        for f in parent.iterdir():
                            if not f.is_file():
                                continue
                            low = f.name.lower()
                            if any(b and str(b).lower() in low for b in stem_bits if b):
                                path = f
                                break
            log(f"[{idx}/{len(items)}] {'DRY ' if args.dry_run else ''}{action} {path.name[:70]} in_crm={(it.get('crm_match') or {}).get('in_crm')}")
            if args.dry_run:
                processed += 1
                continue
            if not path.is_file():
                fail += 1
                log(f"  FAIL missing file: {path}")
                journal.setdefault("entries", {})[key_abs] = {**it, "applied": False, "error": "missing_file"}
                save_journal(journal)
                continue
            try:
                if not (it.get("crm_match") or {}).get("in_crm"):
                    create += 1
                card = ensure_equipment(ssh, it)
                as_photo = bool(it.get("attach_as_photo") or it.get("doc_kind") == "equipment_photo")
                res = attach_file(ssh, path, card, it, as_photo=as_photo)
                if as_photo and it.get("doc_kind") in ("passport", "certificate", "calibration"):
                    attach_file(ssh, path, card, it, as_photo=False)
                journal.setdefault("entries", {})[key_abs] = {
                    **it,
                    "applied": True,
                    "card": card,
                    "apply_result": res,
                }
                ok += 1
                processed += 1
                log(f"  → {res} {card}")
            except Exception as e:
                fail += 1
                log(f"  FAIL {e}")
                journal.setdefault("entries", {})[key_abs] = {**it, "applied": False, "error": str(e)[:300]}
                # reconnect after transport errors
                try:
                    ssh.close()
                except Exception:
                    pass
                try:
                    ssh = ssh_connect()
                    log("  ssh reconnected")
                except Exception as e2:
                    log(f"  ssh reconnect failed: {e2}")
                    save_journal(journal)
                    break
            if processed % 5 == 0 or fail:
                save_journal(journal)
        save_journal(journal)
        log(json.dumps({"ok": ok, "skip": skip, "fail": fail, "create": create}, ensure_ascii=False))
    finally:
        try:
            ssh.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
