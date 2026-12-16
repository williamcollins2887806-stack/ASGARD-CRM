#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Ставит категорию объекта 8 тендерам с обоснованием из документов.

Основание каждой категории — признак из ТЗ (см. tmp/site-category-probe.json
и probe_one_tender.py). Категория определяет ставку смены из тарифной сетки:
ground 5500 · ground_hard 6500 · mlsp 8000 · warehouse 5000.

Ставим в report_json:
  site_category            — канон (mlsp|ground|ground_hard|warehouse)
  site_category_by_mimir   — false (это не модель, а я по документам)
  site_category_reason     — цитата-обоснование
  site_category_source     — 'documents'

Ставки НЕ трогаем здесь: их пересчитает отдельный шаг по тарифной сетке.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

# Категория и обоснование — по фактам из документов, не «на глаз».
PLAN = {
    2168: ("ground_hard",
           "Демонтаж металлоконструкций со стропальными работами: в ТЗ раздел 5 "
           "«план производства работ на высоте», значит работы на высоте."),
    2170: ("ground",
           "Чистка теплообменников в цехе Аммиак-2: в ведомости прямо указано "
           "«расположен — открытая площадка, отм. 0.00 м». Обычные условия."),
    2172: ("ground_hard",
           "Гидромеханическая чистка изнутри аппарата: «вводится внутри аппарата "
           "(стеснённые условия, газоопасные работы)». Замкнутое пространство + газ."),
    2176: ("ground_hard",
           "Ремонт факельного оголовка низкого давления — высотные работы на "
           "объекте заказчика. Пробник дал «warehouse» по фразе «не на территории "
           "подрядчика», это ложное срабатывание."),
    2181: ("ground_hard",
           "Сварочно-монтажные работы по замене запорной арматуры: в ТЗ "
           "«взрывоопасные зоны классов В-1 и В-1а», огневые работы."),
    2187: ("ground_hard",
           "Гидродинамическая промывка растворопроводов под давлением: в "
           "требованиях допусков «работы под давлением, электробезопасность, "
           "работы на высоте»."),
    2189: ("ground_hard",
           "Зачистка резервуаров от нефтегазоводоносных остатков: требуются "
           "«удостоверения о допуске к работам в замкнутых пространствах (ОЗП)»."),
    2190: ("ground_hard",
           "Химическая очистка подогревателей ПГВ: в требованиях «работы в "
           "ограниченных и замкнутых пространствах, работы на высоте»."),
}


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

    ok = 0
    for tid, (cat, reason) in PLAN.items():
        patch = json.dumps({
            "site_category": cat,
            "site_category_by_mimir": False,
            "site_category_source": "documents",
            "site_category_reason": reason
        }, ensure_ascii=False)
        # report_json на проде — уже jsonb, поэтому простое слияние без кастов.
        sql = (
            "UPDATE tender_rp_reviews SET report_json = "
            f"coalesce(report_json, '{{}}'::jsonb) || '{patch}'::jsonb "
            f"WHERE tender_id = {tid} RETURNING tender_id;"
        )
        remote = f"/tmp/cat_{tid}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}",
            timeout=90,
        )
        res = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"  {tid}: ERR {e[:160]}")
        else:
            ok += 1
            print(f"  {tid}: {cat} ← {reason[:60]}…")

    print(f"\nкатегорий поставлено: {ok}/{len(PLAN)}")

    # Проверка, что записалось.
    ids = ",".join(str(i) for i in PLAN)
    check = (
        "SELECT coalesce(json_agg(json_build_object("
        "'id', tender_id, 'cat', report_json->>'site_category', "
        "'src', report_json->>'site_category_source')), '[]'::json)::text "
        f"FROM tender_rp_reviews WHERE tender_id IN ({ids})"
    )
    remote = "/tmp/cat_check.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(check)
    _, out, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=90
    )
    rows = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    print("\nпроверка в БД:")
    for r in sorted(rows, key=lambda x: x.get("id") or 0):
        print(f"  {r.get('id')}: {r.get('cat')} ({r.get('src')})")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
