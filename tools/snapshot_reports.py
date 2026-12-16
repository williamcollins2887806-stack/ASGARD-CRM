#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Снимок report_json 8 тендеров перед пересчётом + выгрузка текста для категорий.

Зачем снимок: пересчёт меняет params сметы (ставки, категорию). Если что-то
пойдёт не так, нужно к чему вернуться — иначе откат невозможен.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]
OUT = Path(__file__).resolve().parents[1] / "tmp" / "snapshot-report-json"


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

    OUT.mkdir(parents=True, exist_ok=True)
    idlist = ",".join(str(i) for i in IDS)
    # JSON-агрегат вместо COPY: не воюем с разделителями и кавычками.
    q = (
        f"SELECT coalesce(json_agg(json_build_object('tender_id', tender_id, "
        f"'report', report_json::jsonb)), '[]'::json)::text FROM tender_rp_reviews "
        f"WHERE tender_id IN ({idlist})"
    )
    remote_sql = "/tmp/snap_reports.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote_sql, "w") as f:
            f.write(q)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote_sql}; rm -f {remote_sql}",
        timeout=180,
    )
    data = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace")
    if e.strip():
        print("STDERR:", e[:300])

    saved = 0
    try:
        rows = json.loads(data) if data else []
    except Exception as ex:
        print("не разобрал ответ:", str(ex)[:200], data[:200])
        rows = []

    for row in rows:
        tid = row.get("tender_id")
        obj = row.get("report") or {}
        p = OUT / f"{tid}.json"
        p.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
        saved += 1
        cat = obj.get("site_category") or "—"
        params = ((obj.get("asgard_smeta") or {}).get("params") or {})
        print(f"  {tid}: site_category={cat} rate_worker={params.get('rate_worker')} rate_master={params.get('rate_master')}")

    print(f"\nснимков сохранено: {saved} → {OUT}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
