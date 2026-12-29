#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fsnb_bridge.py — read-only прослойка ФСНБ/ФГИС ЦС для Мимира (27.12.2026).

Запуск: python3 fsnb_bridge.py <action> '<json args>'
Печатает JSON в stdout. Никаких записей: базы открываются через URI
`file:...?mode=ro`. SQL от модели не принимается — только фиксированные action
и именованные параметры (см. mimir-fsnb.js).

Базы:
  FSNB_DB         (по умолчанию /opt/fsnb/data/fsnb.sqlite)      — ГЭСН/ФЕР + FTS5
  FSNB_INDICES_DB (по умолчанию /opt/fsnb/data/indices.sqlite)   — индексы ФГИС ЦС
"""
import json
import os
import re
import sqlite3
import sys
from pathlib import Path

DATA_DIR = os.environ.get("FSNB_DATA_DIR") or "/opt/fsnb/data"
FSNB_DB = os.environ.get("FSNB_DB") or str(Path(DATA_DIR) / "fsnb.sqlite")
INDICES_DB = os.environ.get("FSNB_INDICES_DB") or str(Path(DATA_DIR) / "indices.sqlite")

SOURCE_URL = "https://fgiscs.minstroyrf.ru/frsn/reference/indexes"
ATTRIBUTION = {
    "source": "ФГИС ЦС (Минстрой России)",
    "legal_basis": "письмо Минстроя России от 08.02.2021 № 4350-ИТ/09",
    "source_url": SOURCE_URL,
}

BASE_PRIORITY = [
    "ГЭСН-2022", "ГЭСНр-2022", "ГЭСНм-2022", "ГЭСНп-2022", "ГЭСНмр-2022",
    "ГЭСН-2020", "ГЭСНр-2020", "ГЭСНм-2020", "ГЭСНп-2020", "ГЭСНмр-2020",
    "ФЕР-2020", "ФЕРр-2020", "ФЕРм-2020", "ФЕРп-2020", "ФЕРмр-2020",
]

# Префиксы выбора базы (как в fsnb-mcp): латиница и кириллица как в шаблонах смет.
BASE_PREFIXES = [
    ("gesn2022:", "ГЭСН-2022"), ("gesn2020:", "ГЭСН-2020"), ("fer2020:", "ФЕР-2020"),
    ("gesnmr2022:", "ГЭСНмр-2022"), ("gesnmr2020:", "ГЭСНмр-2020"),
    ("gesnm2022:", "ГЭСНм-2022"), ("gesnm2020:", "ГЭСНм-2020"),
    ("gesnp2022:", "ГЭСНп-2022"), ("gesnp2020:", "ГЭСНп-2020"),
    ("gesnr2022:", "ГЭСНр-2022"), ("gesnr2020:", "ГЭСНр-2020"),
    ("fermr:", "ФЕРмр-2020"), ("ferm:", "ФЕРм-2020"), ("ferp:", "ФЕРп-2020"),
    ("ferr:", "ФЕРр-2020"), ("fer:", "ФЕР-2020"),
    ("gesnmr:", "ГЭСНмр-2022"), ("gesnm:", "ГЭСНм-2022"), ("gesnp:", "ГЭСНп-2022"),
    ("gesnr:", "ГЭСНр-2022"),
    ("гэснмр", "ГЭСНмр-2022"), ("гэснм", "ГЭСНм-2022"), ("гэснп", "ГЭСНп-2022"),
    ("гэснр", "ГЭСНр-2022"), ("гэсн", "ГЭСН-2022"),
    ("фермр", "ФЕРмр-2020"), ("ферм", "ФЕРм-2020"), ("ферп", "ФЕРп-2020"),
    ("ферр", "ФЕРр-2020"), ("фер", "ФЕР-2020"),
]

UNIT_NAMES = {}


def _norm_code_parts(inp):
    """'fer:12-01-004-04' → ('12-01-004-04', 'ФЕР-2020')."""
    s = str(inp or "").strip()
    low = s.lower()
    for pref, bt in BASE_PREFIXES:
        if low.startswith(pref):
            return s[len(pref):].strip(), bt
    if low.startswith("gesn:"):
        return s[5:].strip(), None
    return s, None


def _open_ro(path):
    if not os.path.exists(path):
        return None
    uri = "file:" + path.replace("\\", "/") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True)
    con.row_factory = sqlite3.Row
    return con


def _round2(v):
    try:
        return round(float(v), 2) if v is not None else None
    except (TypeError, ValueError):
        return None


def _row_to_rate(row):
    r = dict(row)
    has_price = any(r.get(k) is not None for k in ("price_cost", "price_salary", "price_machines", "price_materials"))
    out = {
        "work_code": r.get("code"),
        "name": r.get("name"),
        "unit": r.get("unit"),
        "base_type": r.get("base_type"),
        "edition": r.get("source_edition"),
    }
    if r.get("unit_name"):
        out["unit_name"] = r.get("unit_name")
    if has_price:
        out["base_price"] = {
            "price_level": r.get("price_level"),
            "total": _round2(r.get("price_cost")),
            "ot": _round2(r.get("price_salary")),
            "zpm": _round2(r.get("price_salary_mach")),
            "em": _round2(r.get("price_machines")),
            "m": _round2(r.get("price_materials")),
        }
    if r.get("nr_ref") or r.get("sp_ref") or r.get("nr_percent") is not None or r.get("sp_percent") is not None:
        nrs = {}
        for k in ("nr_ref", "sp_ref"):
            if r.get(k):
                nrs[k] = r.get(k)
        for k in ("nr_percent", "sp_percent"):
            if r.get(k) is not None:
                nrs[k] = r.get(k)
        out["nrs"] = nrs
    out["provenance"] = {
        "source_order": r.get("source_order"),
        "source_edition": r.get("source_edition"),
        "price_level": r.get("price_level"),
        "retrieved_at": r.get("retrieved_at"),
        "source_url": r.get("source_url"),
    }
    return out


def _pick_preferred(rows):
    if not rows:
        return None
    def rank(r):
        bt = r["base_type"] or ""
        return BASE_PRIORITY.index(bt) if bt in BASE_PRIORITY else 99
    return sorted(rows, key=rank)[0]


def _get_rate(con, work_code, base_type=None):
    code, pref_bt = _norm_code_parts(work_code)
    bt = base_type or pref_bt
    if bt:
        rows = con.execute("SELECT * FROM rates WHERE code = ? AND base_type = ?", (code, bt)).fetchall()
        return code, _pick_preferred(rows) if rows else None, bt
    rows = con.execute("SELECT * FROM rates WHERE code = ?", (code,)).fetchall()
    return code, _pick_preferred(rows) if rows else None, None


def _fts_query(q):
    toks = [t for t in re.split(r"\s+", str(q or "").strip()) if t]
    return " ".join('"' + t.replace('"', '""') + '"' for t in toks)


def _manifest(con):
    try:
        rows = con.execute("SELECT key, value FROM manifest").fetchall()
        return {r["key"]: r["value"] for r in rows}
    except sqlite3.Error:
        return {}


# ─── actions ────────────────────────────────────────────────────────────────

def action_search(args):
    con = _open_ro(FSNB_DB)
    if con is None:
        return {"ok": False, "error": "база ФСНБ не установлена на этом сервере (" + FSNB_DB + ")"}
    try:
        q = str(args.get("query") or "").strip()
        if not q:
            return {"ok": False, "error": "нужен query — поисковый запрос по наименованию"}
        limit = max(1, min(int(args.get("limit") or 20), 20))
        base_type = args.get("base_type") or None
        items = []
        try:
            fq = _fts_query(q)
            if base_type:
                rows = con.execute(
                    "SELECT r.code, r.name, r.unit, r.base_type, bm25(rates_fts) AS score "
                    "FROM rates_fts JOIN rates r ON r.rowid = rates_fts.rowid "
                    "WHERE rates_fts MATCH ? AND r.base_type = ? ORDER BY score LIMIT ?",
                    (fq, base_type, limit)).fetchall()
            else:
                rows = con.execute(
                    "SELECT r.code, r.name, r.unit, r.base_type, bm25(rates_fts) AS score "
                    "FROM rates_fts JOIN rates r ON r.rowid = rates_fts.rowid "
                    "WHERE rates_fts MATCH ? ORDER BY score LIMIT ?",
                    (fq, limit)).fetchall()
            for r in rows:
                items.append({"work_code": r["code"], "name": r["name"], "unit": r["unit"],
                              "base_type": r["base_type"]})
        except sqlite3.Error:
            rows = []
        if not items:
            # Фолбэк LIKE: кириллица FTS-токенизатором может не совпасть.
            pat = "%" + q.replace("%", "").replace("_", "") + "%"
            if base_type:
                rows = con.execute(
                    "SELECT code, name, unit, base_type FROM rates WHERE (name LIKE ? OR code LIKE ?) "
                    "AND base_type = ? LIMIT ?", (pat, pat, base_type, limit)).fetchall()
            else:
                rows = con.execute(
                    "SELECT code, name, unit, base_type FROM rates WHERE (name LIKE ? OR code LIKE ?) "
                    "LIMIT ?", (pat, pat, limit)).fetchall()
            for r in rows:
                items.append({"work_code": r["code"], "name": r["name"], "unit": r["unit"],
                              "base_type": r["base_type"]})
        return {"ok": True, "query": q, "count": len(items), "items": items}
    finally:
        con.close()


def action_rate_get(args):
    con = _open_ro(FSNB_DB)
    if con is None:
        return {"ok": False, "error": "база ФСНБ не установлена на этом сервере (" + FSNB_DB + ")"}
    try:
        wc = str(args.get("work_code") or "").strip()
        if not wc:
            return {"ok": False, "error": "нужен work_code — шифр нормы (например fer:12-01-004-04 или 12-01-004-04)"}
        code, row, explicit_bt = _get_rate(con, wc, args.get("base_type") or None)
        if row is None:
            return {"ok": False, "error": "норма не найдена: " + code
                    + ". Проверь шифр или найди по наименованию: fsnb_lookup(action=search, query=…)"}
        out = _row_to_rate(row)
        if not explicit_bt and not _norm_code_parts(wc)[1]:
            bases = [r["base_type"] for r in con.execute(
                "SELECT DISTINCT base_type FROM rates WHERE code = ? ORDER BY base_type", (code,)).fetchall()]
            if len(bases) > 1:
                out["bases_available"] = bases
                out["ambiguity"] = ("Код есть в нескольких базах: " + ", ".join(bases)
                                    + ". Укажи base_type: ГЭСН-2022 для ресурсного, ФЕР-2020 для базисно-индексного.")
        return {"ok": True, **out}
    finally:
        con.close()


def action_resolve(args):
    con = _open_ro(FSNB_DB)
    if con is None:
        return {"ok": False, "error": "база ФСНБ не установлена на этом сервере (" + FSNB_DB + ")"}
    try:
        wc = str(args.get("work_code") or "").strip()
        if not wc:
            return {"ok": False, "error": "нужен work_code — шифр нормы (в т.ч. короткий/устаревший, напр. 58-3-1)"}
        code, _pref = _norm_code_parts(wc)
        bt = args.get("base_type") or None
        if bt:
            exact = con.execute("SELECT * FROM rates WHERE code = ? AND base_type = ?", (code, bt)).fetchall()
        else:
            exact = con.execute("SELECT * FROM rates WHERE code = ? ORDER BY base_type", (code,)).fetchall()
        if not exact:
            return {"ok": True, "input": wc, "normalized": code, "resolved": False, "strategy": "none",
                    "matches": [], "notes": ["Шифр " + code + " не найден ни в одной загруженной базе. "
                                             "Проверь опечатку; если нормы нет — найди по наименованию: fsnb_lookup(action=search)."]}
        notes = []
        matches = [{"code": r["code"], "base_type": r["base_type"], "name": r["name"],
                    "unit": r["unit"], "edition": r["source_edition"], "match": "exact"} for r in exact]
        # Действующая редакция каждого сборника = максимальный год в base_type.
        all_rows = con.execute("SELECT base_type, code, name FROM rates").fetchall()
        year_re = re.compile(r"-(\d{4})$")
        def year_of(bt):
            m = year_re.search(bt or "")
            return int(m.group(1)) if m else None
        def prefix_of(bt):
            return year_re.sub("", bt or "")
        current = {}
        for r in all_rows:
            y = year_of(r["base_type"])
            if y is None:
                continue
            p = prefix_of(r["base_type"])
            if p not in current or y > current[p]:
                current[p] = y
        def is_current(bt):
            y = year_of(bt)
            if y is None:
                return True
            return current.get(prefix_of(bt), y) == y
        prefixes_with_current = {prefix_of(r["base_type"]) for r in exact if is_current(r["base_type"])}
        resolved_prefixes = set()
        def norm_name(n):
            return re.sub(r"\s+", " ", str(n or "")).strip().lower()
        for legacy in exact:
            lp = prefix_of(legacy["base_type"])
            if lp in prefixes_with_current or lp in resolved_prefixes:
                continue
            ly = year_of(legacy["base_type"])
            ny = current.get(lp)
            if ly is None or ny is None or ny <= ly:
                continue
            lname = norm_name(legacy["name"])
            found = []
            for r in all_rows:
                if prefix_of(r["base_type"]) != lp or year_of(r["base_type"]) != ny:
                    continue
                if norm_name(r["name"]) != lname:
                    continue
                if any(m["code"] == r["code"] and m["base_type"] == r["base_type"] for m in matches):
                    continue
                m = {"code": r["code"], "base_type": r["base_type"], "name": r["name"],
                     "edition": r.get("source_edition") if isinstance(r, dict) else None, "match": "same-name"}
                matches.append(m)
                found.append(m)
            if found:
                resolved_prefixes.add(lp)
                notes.append("Код " + legacy["code"] + " — шифр редакции " + legacy["base_type"]
                             + ". В действующей редакции та же норма называется "
                             + ", ".join(f["base_type"] + " / " + f["code"] for f in found) + ". "
                             + "Арифметическая перенумерация не применяется — соответствие установлено по наименованию.")
        for p in {prefix_of(r["base_type"]) for r in exact}:
            if p in prefixes_with_current or p in resolved_prefixes:
                continue
            notes.append("Норма есть только в прошлой редакции; одноимённой нормы в действующей редакции 2022 нет — "
                         "замени аналогом или обоснуй применение старой редакции.")
        same = [m for m in matches if m["match"] == "same-name"]
        return {"ok": True, "input": wc, "normalized": code,
                "resolved": True, "strategy": "same-name" if same else "exact",
                "matches": matches, "notes": notes}
    finally:
        con.close()


def action_composition(args):
    con = _open_ro(FSNB_DB)
    if con is None:
        return {"ok": False, "error": "база ФСНБ не установлена на этом сервере (" + FSNB_DB + ")"}
    try:
        wc = str(args.get("work_code") or "").strip()
        if not wc:
            return {"ok": False, "error": "нужен work_code — шифр нормы"}
        code, row, _bt = _get_rate(con, wc, args.get("base_type") or None)
        if row is None:
            return {"ok": False, "error": "норма не найдена: " + code}
        rows = con.execute(
            "SELECT resource_type, resource_code, resource_name, unit, qty_per_unit, is_abstract, is_service "
            "FROM resources WHERE work_code = ? AND work_base_type = ? ORDER BY id",
            (row["code"], row["base_type"])).fetchall()
        comp = {"labor": [], "labor_machinists": [], "machines": [], "materials": []}
        for r in rows:
            item = {"resource": (r["resource_code"] or "") + (" " + r["resource_name"] if r["resource_name"] else ""),
                    "unit": r["unit"], "qty_per_unit": r["qty_per_unit"]}
            if r["is_abstract"]:
                item["abstract"] = True
            if r["is_service"]:
                item["service"] = True
            # В БД resource_type — не только labor/machines/materials, а коды
            # (1 — труд рабочих, 2 — машинисты, 91.*/2.* — машины). Раскладываем
            # по смыслу: код ресурса «1-…» → labor, «2…» → машинисты/машины,
            # остальное → materials (как в fsnb-mcp, но с реальными кодами).
            rt = str(r["resource_type"] or "").lower()
            rc = str(r["resource_code"] or "")
            nm = str(r["resource_name"] or "").lower()
            if rt in comp:
                bucket = comp[rt]
            elif rc.startswith("1-") or "затраты труда рабочих" in nm or "средний разряд" in nm:
                bucket = comp["labor"]
            elif rc == "2" or "затраты труда машинистов" in nm:
                bucket = comp["labor_machinists"]
            elif rc.startswith("91.") or rc.startswith("9"):
                bucket = comp["machines"]
            else:
                bucket = comp["materials"]
            bucket.append(item)
        return {"ok": True, "work_code": row["code"], "base_type": row["base_type"], "name": row["name"],
                "unit": row["unit"], **comp}
    finally:
        con.close()


def action_bases(args):
    con = _open_ro(FSNB_DB)
    if con is None:
        return {"ok": False, "error": "база ФСНБ не установлена на этом сервере (" + FSNB_DB + ")"}
    try:
        rows = con.execute(
            "SELECT base_type, count(*) AS rate_count, max(source_edition) AS edition "
            "FROM rates GROUP BY base_type ORDER BY base_type").fetchall()
        man = _manifest(con)
        return {"ok": True, "edition": man.get("edition"), "release_date": man.get("release_date"),
                "record_count": man.get("record_count"),
                "bases": [{"base_type": r["base_type"], "rate_count": r["rate_count"], "edition": r["edition"]} for r in rows]}
    finally:
        con.close()


def action_index_meta(args):
    con = _open_ro(INDICES_DB)
    if con is None:
        return {"ok": False, "error": "база индексов ФГИС ЦС не установлена на этом сервере (" + INDICES_DB + ")"}
    try:
        zones = [{"price_zone_id": r["price_zone_id"], "price_zone_name": r["price_zone_name"]}
                 for r in con.execute("SELECT price_zone_id, price_zone_name FROM price_zones ORDER BY price_zone_name").fetchall()]
        periods = [{"period_id": r["period_id"], "period_name": r["period_name"]}
                   for r in con.execute("SELECT DISTINCT period_id, period_name FROM periods ORDER BY period_id DESC").fetchall()]
        man = _manifest(con)
        # Манифест индексов содержит тяжёлый reports[] — оставляем только суть.
        man_brief = {k: man.get(k) for k in ("edition", "source_url", "retrieved_at", "price_zones", "periods", "index_rows", "salary_rows") if man.get(k) is not None}
        return {"ok": True, **ATTRIBUTION, "price_zones": zones, "periods": periods, "manifest": man_brief,
                "note": "Кировская область — price_zone_id 157; актуальный период — первый в periods"}
    finally:
        con.close()


def action_indices(args):
    con = _open_ro(INDICES_DB)
    if con is None:
        return {"ok": False, "error": "база индексов ФГИС ЦС не установлена на этом сервере (" + INDICES_DB + ")"}
    try:
        limit = max(1, min(int(args.get("limit") or 50), 50))
        offset = max(0, int(args.get("offset") or 0))
        where, params = [], []
        for key, col in (("price_zone_id", "price_zone_id"), ("period_id", "period_id"),
                         ("group_number", "group_number")):
            v = args.get(key)
            if v not in (None, ""):
                where.append(col + " = ?")
                params.append(int(v))
        rc = str(args.get("resource_code") or "").strip()
        if rc:
            where.append("resource_code LIKE ?")
            params.append("%" + rc + "%")
        q = str(args.get("query") or "").strip()
        join = ""
        if q:
            join = "JOIN indices_fts f ON f.rowid = indices.id"
            where.append("indices_fts MATCH ?")
            params.append(_fts_query(q))
        wsql = ("WHERE " + " AND ".join(where)) if where else ""
        total = con.execute("SELECT count(*) AS c FROM indices " + join + " " + wsql, params).fetchone()["c"]
        rows = con.execute(
            "SELECT indices.* FROM indices " + join + " " + wsql
            + " ORDER BY period_id DESC, group_number, resource_code LIMIT ? OFFSET ?",
            params + [limit, offset]).fetchall()
        items = []
        for r in rows:
            items.append({
                "price_zone_id": r["price_zone_id"], "price_zone_name": r["price_zone_name"],
                "period_id": r["period_id"], "period_name": r["period_name"],
                "group_number": r["group_number"], "group_name": r["group_name"],
                "resource_code": r["resource_code"], "resource_name": r["resource_name"],
                "unit": r["unit"], "base_price": r["base_price"], "index_value": r["index_value"],
                "source_url": r["source_url"], "retrieved_at": r["retrieved_at"],
            })
        return {"ok": True, **ATTRIBUTION, "total": total, "limit": limit, "offset": offset, "items": items,
                "note": "Сметная цена = base_price × index_value; цены — только из ответа, не выдумывай."}
    finally:
        con.close()


ACTIONS = {
    "search": action_search,
    "rate_get": action_rate_get,
    "resolve": action_resolve,
    "composition": action_composition,
    "bases": action_bases,
    "index_get": action_indices,
    "index_meta": action_index_meta,
}


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    action = sys.argv[1] if len(sys.argv) > 1 else ""
    raw = sys.argv[2] if len(sys.argv) > 2 else "{}"
    try:
        args = json.loads(raw) if raw else {}
        if not isinstance(args, dict):
            args = {}
    except Exception:
        args = {}
    fn = ACTIONS.get(action)
    if not fn:
        print(json.dumps({"ok": False, "error": "неизвестное действие: " + str(action)[:40]}, ensure_ascii=False))
        return
    try:
        res = fn(args)
    except Exception as e:  # noqa: BLE001 — отдаём ошибку в JSON, не stacktrace
        res = {"ok": False, "error": "ошибка прослойки ФСНБ: " + str(e)[:200]}
    print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
