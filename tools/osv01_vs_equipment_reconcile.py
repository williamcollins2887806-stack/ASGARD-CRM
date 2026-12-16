#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сверка ОСВ счёта 01 с equipment в CRM (маркетплейс склада).

Usage:
  python tools/osv01_vs_equipment_reconcile.py --xlsx "PATH.xlsx"
  python tools/osv01_vs_equipment_reconcile.py --xlsx "PATH.xlsx" --apply
  python tools/osv01_vs_equipment_reconcile.py --xlsx "PATH.xlsx" --apply --enqueue-ai
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import uuid
from collections import defaultdict
from datetime import datetime, timezone
from difflib import SequenceMatcher
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))

import openpyxl  # noqa: E402
import paramiko  # noqa: E402

SKIP_NAMES = {
    "01",
    "01.01",
    "01.03",
    "01.09",
    "итого",
    "основные средства",
    "счет",
}
ACCOUNT_RE = re.compile(r"^01(\.\d+)?$")
DUP_SUFFIX_RE = re.compile(r"[\s_\-]*(?:\((\d+)\)|(\d+))\s*$")
SPACE_RE = re.compile(r"\s+")
PUNCT_RE = re.compile(r"[\"'`«»“”„]+")
TYPOS = (
    ("nacbook", "macbook"),
    ("ipone", "iphone"),
    ("электорнасос", "электронасос"),
    ("электродвиатель", "электродвигатель"),
    ("балонная", "баллонная"),
)
# слишком короткие/общие имена CRM без кода модели — не матчим «в лоб»
GENERIC_EQ_NAMES = {
    "насос",
    "шланг",
    "компрессор",
    "генератор",
    "газоанализатор",
    "контейнер",
    "емкость",
    "установка",
    "аппарат",
    "ноутбук",
    "смартфон",
    "шкаф",
    "щит",
    "вентилятор",
    "кабель",
    "рама",
    "мебель",
}
STOP_TOKENS = {
    "в",
    "с",
    "и",
    "на",
    "для",
    "по",
    "из",
    "к",
    "от",
    "шт",
    "мм",
    "квт",
    "бар",
    "л",
    "м",
    "комплекте",
    "сборе",
    "марка",
    "типа",
    "тип",
    "серии",
    "полный",
    "слив",
}
MODEL_RE = re.compile(r"[a-zа-я0-9]*[0-9][a-zа-я0-9\-/]{2,}[a-zа-я0-9]*", re.I)
TOKEN_RE = re.compile(r"[a-zа-я0-9]{3,}", re.I)
TRANSLIT = str.maketrans(
    {
        "а": "a",
        "в": "b",
        "е": "e",
        "к": "k",
        "м": "m",
        "н": "h",
        "о": "o",
        "р": "p",
        "с": "c",
        "т": "t",
        "у": "y",
        "х": "x",
    }
)


def ssh_connect():
    key = None
    key_path = Path.home() / ".ssh" / "asgard_crm_deploy"
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(key_path))
            break
        except Exception:
            continue
    if key is None:
        raise RuntimeError(f"SSH key not loaded: {key_path}")
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(
        "92.242.61.184",
        username="root",
        pkey=key,
        timeout=30,
        banner_timeout=30,
        auth_timeout=30,
    )
    return ssh


def ssh_psql(ssh, sql: str, tag: str = "q") -> str:
    remote = f"/tmp/osv01_{tag}.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -F '\\t' -f {remote}; rm -f {remote}",
        timeout=180,
    )
    data = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace").strip()
    if e and "NOTICE" not in e:
        # keep going but surface errors
        sys.stderr.write(f"[{tag}] STDERR: {e[:800]}\n")
    return data


def normalize_name(name: str) -> str:
    s = str(name or "").strip().lower().replace("ё", "е")
    s = PUNCT_RE.sub("", s)
    s = s.replace(",", ".")
    s = s.replace("*", "x")
    s = SPACE_RE.sub(" ", s)
    s = DUP_SUFFIX_RE.sub("", s).strip()
    for a, b in TYPOS:
        s = s.replace(a, b)
    # drop trailing year/bu noise for match only
    s = re.sub(r",?\s*бу\s*\(\d{4}\s*г\.?\)", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def tokens(name: str) -> set[str]:
    base = normalize_name(name)
    return {t for t in TOKEN_RE.findall(base) if t not in STOP_TOKENS}


def _latinize(s: str) -> str:
    return s.translate(TRANSLIT)


_UNITISH_RE = re.compile(
    r"^\d+([.,]\d+)?(бар|квт|квтч|мм|см|м|л|лмин|об|мин|кг|г|шт|фут|футов|м3|мкуб)$",
    re.I,
)


def model_codes(name: str) -> set[str]:
    base = normalize_name(name).replace(" ", "")
    codes = set()
    for m in MODEL_RE.findall(base):
        c = m.lower().replace(" ", "")
        # «300бар», «2квт», «100л/мин» — не модель
        c_flat = re.sub(r"[\-/._]", "", c)
        if _UNITISH_RE.match(c_flat) or _UNITISH_RE.match(_latinize(c_flat)):
            continue
        if len(c) >= 4:
            codes.add(c)
            codes.add(_latinize(c))
        if len(c_flat) >= 4:
            codes.add(c_flat)
            codes.add(_latinize(c_flat))
        # digits-only core length>=5 (10020, 2786127) — «100/300» слишком коротко
        digits = re.sub(r"\D", "", c)
        if len(digits) >= 5:
            codes.add(digits)
    return {c for c in codes if len(c) >= 4 and not _UNITISH_RE.match(c)}


def token_jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    return inter / len(a | b)


def model_overlap_score(ma: set[str], mb: set[str]) -> float:
    if not ma or not mb:
        return 0.0
    inter = ma & mb
    if inter:
        # длинный общий код — почти точное совпадение модели
        if any(len(x) >= 6 for x in inter):
            return 0.55
        if any(len(x) >= 5 for x in inter):
            return 0.40
        return 0.22
    # частичное вхождение только для длинных кодов
    for x in ma:
        if len(x) < 6:
            continue
        for y in mb:
            if len(y) < 6:
                continue
            if x in y or y in x:
                return 0.45
    return 0.0


def parse_osv(xlsx_path: Path) -> list[dict]:
    wb = openpyxl.load_workbook(xlsx_path, data_only=True, read_only=True)
    ws = wb[wb.sheetnames[0]]
    rows = []
    seen_keys = set()
    for i, row in enumerate(ws.iter_rows(values_only=True), start=1):
        if not row or row[0] is None:
            continue
        name = str(row[0]).strip()
        if not name:
            continue
        low = name.lower()
        if low in SKIP_NAMES or ACCOUNT_RE.match(name) or low.startswith("ответственный"):
            continue
        if "оборотно-сальдовая" in low or 'ооо "асгард' in low or "выводимые данные" in low:
            continue
        if "единица измерения" in low or name == "Счет":
            continue
        # ending debit (col F index 5) preferred; fallback opening debit / period debit
        end_debit = row[5] if len(row) > 5 else None
        open_debit = row[1] if len(row) > 1 else None
        turn_debit = row[3] if len(row) > 3 else None
        turn_credit = row[4] if len(row) > 4 else None
        price = None
        for cand in (end_debit, open_debit, turn_debit):
            if isinstance(cand, (int, float)) and cand > 0:
                price = float(cand)
                break
        if price is None:
            # disposed fully? still keep if had opening
            continue
        m = DUP_SUFFIX_RE.search(name)
        unit_idx = None
        if m:
            unit_idx = int(m.group(1) or m.group(2))
        base = normalize_name(name)
        # unique key: raw name once (OSV may repeat under 01.03/01.09)
        raw_key = name.lower()
        if raw_key in seen_keys:
            continue
        seen_keys.add(raw_key)
        rows.append(
            {
                "row": i,
                "name": name,
                "base": base,
                "unit_idx": unit_idx,
                "price": round(price, 2),
                "open_debit": float(open_debit) if isinstance(open_debit, (int, float)) else None,
                "turn_debit": float(turn_debit) if isinstance(turn_debit, (int, float)) else None,
                "turn_credit": float(turn_credit) if isinstance(turn_credit, (int, float)) else None,
                "end_debit": float(end_debit) if isinstance(end_debit, (int, float)) else None,
            }
        )
    wb.close()
    return rows


def load_equipment(ssh) -> list[dict]:
    sql = """
COPY (
  SELECT e.id,
         COALESCE(e.name,''),
         COALESCE(e.brand,''),
         COALESCE(e.model,''),
         COALESCE(e.purchase_price::text,''),
         COALESCE(e.book_value::text,''),
         COALESCE(e.quantity::text,'1'),
         COALESCE(e.status,''),
         COALESCE(e.market_card_key,''),
         COALESCE(e.photo_url,''),
         COALESCE(e.photo_source,''),
         COALESCE(e.attrs->>'description_ai',''),
         COALESCE(e.inventory_number,''),
         COALESCE(e.serial_number,''),
         COALESCE(e.notes,''),
         CASE WHEN e.deleted_at IS NULL THEN '0' ELSE '1' END
  FROM equipment e
  WHERE COALESCE(e.is_active, true) IS TRUE
  ORDER BY e.id
) TO STDOUT WITH (FORMAT text, DELIMITER E'\\t', NULL '')
"""
    raw = ssh_psql(ssh, sql, "eq_dump")
    items = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) < 16:
            continue
        (
            eid,
            name,
            brand,
            model,
            purchase_price,
            book_value,
            quantity,
            status,
            market_card_key,
            photo_url,
            photo_source,
            description_ai,
            inventory_number,
            serial_number,
            notes,
            deleted,
        ) = parts[:16]
        if deleted == "1":
            continue
        try:
            price = float(purchase_price) if purchase_price else None
        except ValueError:
            price = None
        try:
            book = float(book_value) if book_value else None
        except ValueError:
            book = None
        try:
            qty = float(quantity) if quantity else 1.0
        except ValueError:
            qty = 1.0
        items.append(
            {
                "id": int(eid),
                "name": name,
                "base": normalize_name(name),
                "brand": brand or None,
                "model": model or None,
                "purchase_price": price,
                "book_value": book,
                "quantity": qty,
                "status": status,
                "market_card_key": market_card_key or None,
                "photo_url": photo_url or None,
                "photo.photo_source": photo_source or None,
                "photo_source": photo_source or None,
                "description_ai": description_ai or None,
                "inventory_number": inventory_number or None,
                "serial_number": serial_number or None,
                "notes": notes or None,
            }
        )
    return items


def similarity_pair(osv_name: str, eq: dict, osv_toks: set[str] | None = None, osv_models: set[str] | None = None) -> float:
    a = normalize_name(osv_name)
    b = eq["base"]
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0

    ta = osv_toks if osv_toks is not None else tokens(osv_name)
    tb = eq.get("_tokens") or tokens(eq["name"])
    jac = token_jaccard(ta, tb)
    ma = osv_models if osv_models is not None else model_codes(osv_name)
    mb = eq.get("_models") or model_codes(eq["name"])
    model_hit = model_overlap_score(ma, mb)

    # быстрый отсев: нет ни токенов, ни модели
    if jac < 0.08 and model_hit < 0.22:
        return 0.0

    shorter, longer = (a, b) if len(a) <= len(b) else (b, a)
    if len(shorter) >= 16 and shorter in longer:
        seq = 0.94
    else:
        seq = SequenceMatcher(None, a, b).ratio()

    score = 0.40 * seq + 0.30 * jac + model_hit
    if eq.get("brand") and normalize_name(eq["brand"]) in a:
        score += 0.04
    if eq.get("model"):
        em = normalize_name(eq["model"]).replace(" ", "")
        if em and em in a.replace(" ", ""):
            score += 0.08

    # бренд/модель в коротком складском имени (преус, мангуст, колион, уодн)
    for t in tb:
        if len(t) >= 4 and t in ta and not t.isdigit():
            score += 0.06
            break

    if b in GENERIC_EQ_NAMES or len(b) <= 8:
        if model_hit < 0.35:
            score *= 0.30

    # сильный код модели → минимум порога принятия
    if model_hit >= 0.40:
        score = max(score, 0.70)

    return min(score, 1.0)


def prep_equipment(equipment: list[dict]) -> dict[str, list[dict]]:
    """Индекс по токенам + предрасчёт models/tokens."""
    index: dict[str, list[dict]] = defaultdict(list)
    for eq in equipment:
        eq["_tokens"] = tokens(eq["name"])
        eq["_models"] = model_codes(eq["name"])
        for t in eq["_tokens"]:
            index[t].append(eq)
        for m in eq["_models"]:
            if len(m) >= 5:
                index[f"m:{m}"].append(eq)
    return index


def candidate_pool(osv_item: dict, index: dict[str, list[dict]], equipment: list[dict], used_ids: set[int]) -> list[dict]:
    toks = osv_item.get("_tokens") or tokens(osv_item["name"])
    models = osv_item.get("_models") or model_codes(osv_item["name"])
    osv_item["_tokens"] = toks
    osv_item["_models"] = models
    seen = set()
    pool = []
    keys = list(toks) + [f"m:{m}" for m in models if len(m) >= 5]
    for k in keys:
        for eq in index.get(k, []):
            if eq["id"] in used_ids or eq["id"] in seen:
                continue
            seen.add(eq["id"])
            pool.append(eq)
    # fallback: если индекс пуст — не сканируем всё (слишком дорого), вернём []
    return pool


def best_matches(
    osv_item: dict,
    equipment: list[dict],
    used_ids: set[int],
    index: dict[str, list[dict]] | None = None,
) -> list[tuple[float, dict]]:
    pool = candidate_pool(osv_item, index or {}, equipment, used_ids) if index else [
        e for e in equipment if e["id"] not in used_ids
    ]
    scored = []
    for eq in pool:
        score = similarity_pair(
            osv_item["name"],
            eq,
            osv_toks=osv_item.get("_tokens"),
            osv_models=osv_item.get("_models"),
        )
        if score >= 0.55:
            scored.append((score, eq))
    scored.sort(key=lambda x: (-x[0], x[1]["id"]))
    return scored[:8]


def completeness(eq: dict) -> dict:
    issues = []
    if not eq.get("purchase_price") or eq["purchase_price"] <= 0:
        issues.append("no_price")
    if not eq.get("description_ai"):
        issues.append("no_description")
    if not eq.get("photo_url"):
        issues.append("no_photo")
    if not eq.get("market_card_key"):
        issues.append("no_market_key")
    if not eq.get("brand") and not eq.get("model"):
        # soft
        pass
    return {"ok": len(issues) == 0, "issues": issues}


def sql_literal(s: str | None) -> str:
    if s is None:
        return "NULL"
    return "'" + str(s).replace("'", "''") + "'"


def sql_num(v) -> str:
    if v is None:
        return "NULL"
    return str(float(v))


def build_apply_sql(report: dict, enqueue_ai: bool) -> str:
    stmts = ["BEGIN;"]
    # system actor: first ADMIN
    stmts.append(
        """
DO $$
DECLARE
  actor_id INT;
  wh_id INT;
  eq_id INT;
  qr UUID;
BEGIN
  SELECT id INTO actor_id FROM users WHERE role='ADMIN' AND is_active IS TRUE ORDER BY id LIMIT 1;
  IF actor_id IS NULL THEN
    SELECT id INTO actor_id FROM users ORDER BY id LIMIT 1;
  END IF;
  SELECT id INTO wh_id FROM warehouses WHERE is_main IS TRUE LIMIT 1;
"""
    )
    for item in report["to_create"]:
        name = item["name"]
        price = item["price"]
        notes = f"Импорт из ОСВ 01 ({item.get('source_period', '2026')}); book={price}"
        inv = f"OSV01-{uuid.uuid4().hex[:10].upper()}"
        stmts.append(
            f"""
  qr := gen_random_uuid();
  INSERT INTO equipment (
    name, inventory_number, qr_uuid, qr_code,
    purchase_price, book_value, quantity, unit,
    status, warehouse_id, condition, notes, attrs, created_by, created_at, updated_at
  ) VALUES (
    {sql_literal(name)}, {sql_literal(inv)}, qr, qr::text,
    {sql_num(price)}, {sql_num(price)}, 1, 'шт',
    'on_warehouse', wh_id, 'good', {sql_literal(notes)},
    jsonb_build_object('osv01_import', true, 'osv01_price', {sql_num(price)}, 'osv01_name', {sql_literal(name)}),
    actor_id, NOW(), NOW()
  ) RETURNING id INTO eq_id;
"""
        )
        if enqueue_ai:
            stmts.append(
                """
  INSERT INTO market_ai_jobs(entity_type, entity_id, job_type, status, payload, next_run_at)
  VALUES ('equipment', eq_id, 'assign_key', 'pending', jsonb_build_object('source','osv01'), NOW());
  INSERT INTO market_ai_jobs(entity_type, entity_id, job_type, status, payload, next_run_at)
  VALUES ('equipment', eq_id, 'description', 'pending', jsonb_build_object('source','osv01'), NOW());
"""
            )

    for upd in report["to_update"]:
        sets = ["updated_at=NOW()"]
        attrs_bits = []
        if upd.get("set_price"):
            sets.append(f"purchase_price={sql_num(upd['set_price'])}")
            sets.append(f"book_value=COALESCE(book_value, {sql_num(upd['set_price'])})")
            attrs_bits.append(f"'osv01_price', to_jsonb({sql_num(upd['set_price'])}::numeric)")
        if upd.get("append_note"):
            sets.append(
                f"notes=CASE WHEN notes IS NULL OR btrim(notes)='' THEN {sql_literal(upd['append_note'])} "
                f"WHEN notes ILIKE '%' || {sql_literal(upd['append_note'])} || '%' THEN notes "
                f"ELSE notes || E'\\n' || {sql_literal(upd['append_note'])} END"
            )
        attrs_bits.append("'osv01_matched_at', to_jsonb(NOW())")
        attrs_bits.append(f"'osv01_name', to_jsonb({sql_literal(upd['osv_name'])}::text)")
        sets.append(
            "attrs = COALESCE(attrs,'{}'::jsonb) || jsonb_build_object("
            + ", ".join(attrs_bits)
            + ")"
        )
        stmts.append(f"  UPDATE equipment SET {', '.join(sets)} WHERE id={int(upd['id'])};")
        if enqueue_ai and upd.get("enqueue"):
            eid = int(upd["id"])
            if "no_market_key" in upd.get("issues", []):
                stmts.append(
                    f"""
  INSERT INTO market_ai_jobs(entity_type, entity_id, job_type, status, payload, next_run_at)
  SELECT 'equipment', {eid}, 'assign_key', 'pending', jsonb_build_object('source','osv01'), NOW()
  WHERE NOT EXISTS (
    SELECT 1 FROM market_ai_jobs
    WHERE entity_type='equipment' AND entity_id={eid} AND job_type='assign_key'
      AND status IN ('pending','running','blocked')
  );
"""
                )
            if "no_description" in upd.get("issues", []):
                stmts.append(
                    f"""
  INSERT INTO market_ai_jobs(entity_type, entity_id, job_type, status, payload, next_run_at)
  SELECT 'equipment', {eid}, 'description', 'pending', jsonb_build_object('source','osv01'), NOW()
  WHERE NOT EXISTS (
    SELECT 1 FROM market_ai_jobs
    WHERE entity_type='equipment' AND entity_id={eid} AND job_type='description'
      AND status IN ('pending','running','blocked')
  );
"""
                )
            if "no_photo" in upd.get("issues", []) or "no_market_key" in upd.get("issues", []):
                # photo job needs archetype; assign_key cron will create key then we may need photo later.
                # Also enqueue photo for existing key if present.
                if upd.get("market_card_key"):
                    key = upd["market_card_key"]
                    stmts.append(
                        f"""
  INSERT INTO market_ai_jobs(entity_type, archetype_key, job_type, status, payload, next_run_at)
  SELECT 'archetype', {sql_literal(key)}, 'photo', 'pending', jsonb_build_object('source','osv01','equipment_id',{eid}), NOW()
  WHERE NOT EXISTS (
    SELECT 1 FROM market_ai_jobs
    WHERE entity_type='archetype' AND archetype_key={sql_literal(key)} AND job_type='photo'
      AND status IN ('pending','running','blocked')
  );
"""
                    )

    stmts.append("END $$;")
    stmts.append("COMMIT;")
    return "\n".join(stmts)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--xlsx", required=True)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--enqueue-ai", action="store_true")
    ap.add_argument(
        "--out",
        default=str(
            Path(__file__).resolve().parents[1]
            / "tests"
            / "reports"
            / "OSV01-EQUIPMENT-RECONCILE.json"
        ),
    )
    args = ap.parse_args()
    xlsx = Path(args.xlsx)
    if not xlsx.exists():
        print(f"FAIL: file not found: {xlsx}")
        return 1

    osv = parse_osv(xlsx)
    print(f"OSV rows (unique assets with value): {len(osv)}")

    ssh = ssh_connect()
    try:
        equipment = load_equipment(ssh)
        print(f"CRM equipment (active): {len(equipment)}")

        # group CRM by base for qty awareness
        by_base: dict[str, list[dict]] = defaultdict(list)
        for eq in equipment:
            by_base[eq["base"]].append(eq)
        eq_index = prep_equipment(equipment)

        used_ids: set[int] = set()
        matched = []
        missing = []
        weak = []
        to_update = []
        to_create = []

        # Prefer exact base matches first (consume units)
        osv_sorted = sorted(osv, key=lambda x: x["base"])
        for item in osv_sorted:
            # exact pool
            pool = [e for e in by_base.get(item["base"], []) if e["id"] not in used_ids]
            score = 1.0
            eq = None
            if pool:
                eq = pool[0]
            else:
                cands = best_matches(item, equipment, used_ids, index=eq_index)
                if cands and cands[0][0] >= 0.62:
                    score, eq = cands[0]
                    if score < 0.72:
                        weak.append(
                            {
                                "osv": {
                                    "name": item["name"],
                                    "price": item["price"],
                                    "base": item["base"],
                                },
                                "candidate": {
                                    "id": eq["id"],
                                    "name": eq["name"],
                                    "score": round(score, 3),
                                },
                                "auto": True,
                            }
                        )
                elif cands and cands[0][0] >= 0.55:
                    # ниже порога авто-принятия — только в отчёт, карточку не трогаем
                    weak.append(
                        {
                            "osv": {
                                "name": item["name"],
                                "price": item["price"],
                                "base": item["base"],
                            },
                            "candidate": {
                                "id": cands[0][1]["id"],
                                "name": cands[0][1]["name"],
                                "score": round(cands[0][0], 3),
                            },
                            "auto": False,
                        }
                    )

            if eq is None:
                clean = {
                    "row": item["row"],
                    "name": item["name"],
                    "base": item["base"],
                    "unit_idx": item.get("unit_idx"),
                    "price": item["price"],
                    "end_debit": item.get("end_debit"),
                }
                missing.append(clean)
                to_create.append(
                    {
                        "name": item["name"],
                        "price": item["price"],
                        "base": item["base"],
                        "source_period": "01.01.2026-03.12.2026",
                    }
                )
                continue

            used_ids.add(eq["id"])
            comp = completeness(eq)
            price_gap = False
            set_price = None
            if item["price"] and (
                not eq.get("purchase_price")
                or abs(float(eq["purchase_price"]) - float(item["price"])) > 1.0
            ):
                # fill empty price always; if both present and differ — flag, don't overwrite silently
                if not eq.get("purchase_price") or eq["purchase_price"] <= 0:
                    set_price = item["price"]
                    price_gap = True
                else:
                    price_gap = True  # mismatch report only

            issues = list(comp["issues"])
            if price_gap and set_price:
                issues.append("price_filled_from_osv")
            elif price_gap:
                issues.append("price_mismatch")

            rec = {
                "osv_name": item["name"],
                "osv_price": item["price"],
                "score": round(score, 3),
                "equipment_id": eq["id"],
                "equipment_name": eq["name"],
                "purchase_price": eq.get("purchase_price"),
                "issues": issues,
                "market_card_key": eq.get("market_card_key"),
                "has_photo": bool(eq.get("photo_url")),
                "has_description": bool(eq.get("description_ai")),
            }
            matched.append(rec)

            need_update = bool(set_price) or any(
                x in issues for x in ("no_description", "no_photo", "no_market_key")
            )
            if need_update:
                to_update.append(
                    {
                        "id": eq["id"],
                        "osv_name": item["name"],
                        "set_price": set_price,
                        "append_note": f"Сверка ОСВ 01: {item['name']} = {item['price']} ₽",
                        "issues": issues,
                        "enqueue": True,
                        "market_card_key": eq.get("market_card_key"),
                    }
                )

        # CRM-only with high value? optional later
        report = {
            "at": datetime.now(timezone.utc).isoformat(),
            "xlsx": str(xlsx),
            "osv_count": len(osv),
            "equipment_count": len(equipment),
            "matched": len(matched),
            "missing": len(missing),
            "weak_matches": len(weak),
            "incomplete_matched": sum(1 for m in matched if m["issues"]),
            "to_create_count": len(to_create),
            "to_update_count": len(to_update),
            "matched_rows": matched,
            "missing_rows": missing,
            "weak_rows": weak,
            "to_create": to_create,
            "to_update": to_update,
        }

        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

        # human summary md
        md = out.with_suffix(".md")
        lines = [
            f"# Сверка ОСВ 01 ↔ equipment",
            f"",
            f"- Время: `{report['at']}`",
            f"- ОСВ строк: **{report['osv_count']}**",
            f"- CRM equipment: **{report['equipment_count']}**",
            f"- Совпало: **{report['matched']}**",
            f"- Нет в CRM: **{report['missing']}**",
            f"- Слабые совпадения: **{report['weak_matches']}**",
            f"- Совпали, но неполные: **{report['incomplete_matched']}**",
            f"",
            f"## Нет в CRM ({len(missing)})",
        ]
        for m in missing:
            lines.append(f"- {m['name']} — {m['price']:,.2f} ₽".replace(",", " "))
        lines.append("")
        lines.append(f"## Неполные карточки ({len([x for x in matched if x['issues']])})")
        for m in matched:
            if not m["issues"]:
                continue
            lines.append(
                f"- id={m['equipment_id']}: {m['equipment_name']} ← «{m['osv_name']}» "
                f"[{', '.join(m['issues'])}] score={m['score']}"
            )
        if weak:
            lines.append("")
            lines.append(f"## Слабые совпадения (проверить вручную) ({len(weak)})")
            for w in weak:
                lines.append(
                    f"- ОСВ «{w['osv']['name']}» ≈ id={w['candidate']['id']} "
                    f"«{w['candidate']['name']}» score={w['candidate']['score']}"
                )
        md.write_text("\n".join(lines), encoding="utf-8")
        print(f"Report: {out}")
        print(f"Markdown: {md}")
        print(
            f"SUMMARY matched={report['matched']} missing={report['missing']} "
            f"incomplete={report['incomplete_matched']} weak={report['weak_matches']}"
        )

        if args.apply:
            sql = build_apply_sql(report, enqueue_ai=args.enqueue_ai)
            sql_path = out.with_suffix(".apply.sql")
            sql_path.write_text(sql, encoding="utf-8")
            print(f"Apply SQL: {sql_path} ({len(to_create)} create, {len(to_update)} update)")
            # push and execute
            remote = "/tmp/osv01_apply.sql"
            with ssh.open_sftp() as sftp:
                with sftp.open(remote, "w") as f:
                    f.write(sql)
            _, outb, errb = ssh.exec_command(
                f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f {remote}",
                timeout=300,
            )
            stdout = outb.read().decode("utf-8", "replace")
            stderr = errb.read().decode("utf-8", "replace")
            print(stdout[-2000:])
            if stderr.strip():
                print("APPLY STDERR:", stderr[:2000])
            # verify counts
            verify = ssh_psql(
                ssh,
                "SELECT count(*) FROM equipment WHERE attrs->>'osv01_import'='true';",
                "verify",
            ).strip()
            print(f"VERIFY osv01_import rows: {verify}")
        else:
            print("Dry-run only. Add --apply [--enqueue-ai] to write to prod.")
    finally:
        ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
