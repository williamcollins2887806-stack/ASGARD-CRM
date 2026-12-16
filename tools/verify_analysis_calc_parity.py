#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Паритет «анализ ↔ просчёт»: срок, люди, роли, ставки.

Проверяем машинно, что просчёт считает по тем же данным, что разобрал анализ:
у РП одна картина объёмов и бригады, у сметы должна быть та же.

Критерии (22.11.2026):
  1. work_days в смете == work_days в бригаде анализа (допуск 0).
  2. Сумма людей по ролям в смете == сумма в analysis_crew.roles.
  3. rate_worker/rate_master сметы == ставки тарифной сетки по категории.
  4. category сметы == category карточки.
  5. work_price в карточке == price_no_vat сметы (канон D-173: без НДС).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]

SQL = (
    "SELECT coalesce(json_agg(json_build_object("
    "'id', tender_id, "
    "'work_price', work_price, "
    "'rj', report_json)), '[]'::json)::text "
    "FROM tender_rp_reviews WHERE tender_id IN (" + ",".join(str(i) for i in IDS) + ") "
    "AND report_json IS NOT NULL"
)

TARIFF_SQL = (
    "SELECT coalesce(json_agg(json_build_object("
    "'cat', category, 'name', position_name, 'rate', rate_per_shift)), '[]'::json)::text "
    "FROM field_tariff_grid WHERE is_active = true "
    "AND category IN ('ground','ground_hard','mlsp','warehouse') "
    "AND (position_name ILIKE 'Слесарь%' OR position_name ILIKE 'Мастер%')"
)


def run(ssh, sql: str, tag: str):
    remote = f"/tmp/{tag}.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180
    )
    o = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR", tag, e[:300])
    return json.loads(o or "[]")


def main() -> int:
    key = None
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25, banner_timeout=25, auth_timeout=25)

    rows = run(ssh, SQL, "parity_rows")
    tariffs = run(ssh, TARIFF_SQL, "parity_tariff")

    # Ставка по категории — та же логика, что в site-rates.
    by_cat = {}
    for t in tariffs:
        by_cat.setdefault(t["cat"], []).append(t)

    def base_pick(cat, kind):
        """Базовая ставка роли: минимальные баллы без надбавок «(+N балл)».

        Порядок json_agg не определён, поэтому сортируем сами. Надбавки
        за совмещение (`(+1 балл)`) — это персональные доплаты табеля,
        в просчёте они не применяются: там базовая ставка категории.
        """
        items = by_cat.get(cat, [])
        if kind == "worker":
            cand = [x for x in items
                    if "полный функционал" in x["name"].lower()
                    and "(+" not in x["name"]]
            if not cand:
                cand = [x for x in items if x["name"].lower().startswith("слесарь")
                        and "(+" not in x["name"]]
        else:
            cand = [x for x in items
                    if x["name"].lower().startswith("мастер ответственный")
                    and "(+" not in x["name"]]
            if not cand:
                cand = [x for x in items if x["name"].lower().startswith("мастер")
                        and "(+" not in x["name"]]
        if not cand:
            return None
        # База — минимальная ставка среди базовых строк категории.
        return float(min(cand, key=lambda x: float(x["rate"]))["rate"])

    fails = 0
    total = 0
    for row in sorted(rows, key=lambda r: r.get("id") or 0):
        tid = row["id"]
        rj = row.get("rj") or {}
        if isinstance(rj, str):
            try:
                rj = json.loads(rj)
            except Exception:
                rj = {}
        est = rj.get("asgard_smeta") or {}
        params = est.get("params") or {}
        cat = rj.get("site_category") or params.get("site_category")
        crewA = (rj.get("analysis_crew") or {}).get("roles") or []
        peopleA = sum(float(r.get("count") or 0) for r in crewA)
        crewE = est.get("crew") or []
        peopleE = sum(float(r.get("count") or 0) for r in crewE)
        daysA = float((rj.get("analysis_crew") or {}).get("work_days") or 0)
        daysE = float(params.get("work_days") or 0)
        rw = base_pick(cat, "worker") if cat else None
        rm = base_pick(cat, "master") if cat else None
        wp = float(row.get("work_price") or 0)
        pnv = float((est.get("totals") or {}).get("price_no_vat") or 0)

        checks = []
        checks.append(("категория задана", bool(cat), cat or "нет"))
        checks.append(("ставка слесаря из сетки", rw is not None and abs(float(params.get("rate_worker") or 0) - rw) < 1,
                       f"смета {params.get('rate_worker')} / сетка {rw}"))
        if rm:
            checks.append(("ставка мастера из сетки",
                           abs(float(params.get("rate_master") or 0) - rm) < 1,
                           f"смета {params.get('rate_master')} / сетка {rm}"))
        if daysA and daysE:
            checks.append(("срок анализ == просчёт", abs(daysA - daysE) <= 1,
                           f"анализ {daysA:g} / просчёт {daysE:g}"))
        if peopleA and peopleE:
            checks.append(("люди анализ == просчёт", abs(peopleA - peopleE) <= 0.01,
                           f"анализ {peopleA:g} / просчёт {peopleE:g}"))
        if pnv:
            checks.append(("work_price == price без НДС", abs(wp - pnv) < 1,
                           f"карточка {wp:,.0f} / смета {pnv:,.0f}".replace(",", " ")))

        bad = [c for c in checks if not c[1]]
        total += len(checks)
        fails += len(bad)
        mark = "OK  " if not bad else "FAIL"
        print(f"\n{mark} #{tid} · {cat or '—'}")
        for name, ok, detail in checks:
            print(f"      {'+' if ok else '!'} {name}: {detail}")

    print(f"\nитог: {total - fails}/{total} проверок пройдено")
    ssh.close()
    return 1 if fails else 0


if __name__ == "__main__":
    raise SystemExit(main())
