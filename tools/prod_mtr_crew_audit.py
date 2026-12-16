#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""МТР и бригада по 8 тендерам: что реально заполнено, где пусто.

Проверяем не «есть ли массив», а пригодность: у МТР должна быть цена или
источник «заказчик», у бригады — роли и люди. Пустой блок = незаконченная
работа, а не «нет данных».
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]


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

    sql = (
        "SELECT coalesce(json_agg(json_build_object("
        "'id', tender_id, 'rj', report_json)), '[]'::json)::text "
        f"FROM tender_rp_reviews WHERE tender_id IN ({','.join(str(i) for i in IDS)})"
    )
    remote = "/tmp/mtr_check.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180
    )
    rows = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR", e[:300])

    for row in sorted(rows, key=lambda r: r.get("id") or 0):
        tid = row["id"]
        rj = row.get("rj") or {}
        if isinstance(rj, str):
            try:
                rj = json.loads(rj)
            except Exception:
                rj = {}
        est = rj.get("asgard_smeta") or {}
        mtr = est.get("mtr") or rj.get("mtr") or rj.get("mtr_suggestions") or []
        crew = est.get("crew") or (rj.get("analysis_crew") or {}).get("roles") or []
        pos = rj.get("dv_positions") or []

        # Цена обязательна только для закупки и аренды. Материал заказчика
        # приходит бесплатно, своё оборудование со склада — амортизация в B4,
        # закупочной цены у него нет и быть не должно.
        needs_price = ('purchase', 'rent')
        no_price = [m for m in mtr
                    if (m.get('source') or 'purchase') in needs_price
                    and not (float(m.get('price') or 0) > 0)]
        print(f"\n#{tid}  позиций {len(pos)} · МТР {len(mtr)} · бригада {len(crew)}")
        if mtr:
            for m in mtr[:6]:
                pr = m.get('price')
                src = m.get('source') or '—'
                mark = "" if (pr and float(pr) > 0) or src not in needs_price else "  ← НУЖНА ЦЕНА"
                print(f"    МТР: {str(m.get('name'))[:44]:<44} {m.get('qty')} {m.get('unit') or '':<6} "
                      f"{pr if pr else '—':>10} ₽  [{src}]{mark}")
        else:
            print("    МТР: ПУСТО")
        if crew:
            for c in crew[:6]:
                print(f"    бриг: {str(c.get('role'))[:32]:<32} × {c.get('count')}")
        else:
            print("    бригада: ПУСТО")
        if no_price:
            print(f"    ! закупок/аренды без цены: {len(no_price)}")

    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
