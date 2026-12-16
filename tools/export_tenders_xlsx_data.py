#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Excel по 8 тендерам: лист на тендер — работы, расчёт трудоёмкости, бригада, заезды.

Структура листа (как просил РП: «чтобы я понял расчёт трудоёмкости»):
  1. ШАПКА      — тендер, заказчик, категория объекта, ставки, итоги сметы.
  2. РАБОТЫ (ДВ) — по каждой позиции: объём, единица, норма, откуда норма,
                   формула расчёта и часы. Явно показано «объём ÷ норма».
  3. ТРУДОЁМКОСТЬ — расшифровка: часы = только исполнители; как получен срок.
  4. БРИГАДА    — роли, люди, смены, чел·смены, ставки, суммы (A1–A7).
  5. ЗАЕЗДЫ     — дорога, мобилизация, проживание, пайковые.
  6. МТР        — источник, цена, откуда цена.
  7. ИТОГИ      — разделы A–R, себестоимость, цена без/с НДС.

Данные — из прод-БД (report_json), не из локальной копии.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]
OUT = Path(__file__).resolve().parent.parent / "docs-output" / "tenders8-norms.json"
LOSS_MIN = 165


def connect():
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
    return ssh


def fetch(ssh):
    sql = f"""
SELECT jsonb_agg(jsonb_build_object(
  'tid', r.tender_id,
  'decision', r.decision,
  'site_category', r.report_json->>'site_category',
  'positions', r.report_json->'dv_positions',
  'crew', r.report_json->'analysis_crew',
  'est', r.report_json->'asgard_smeta',
  'visits', r.report_json->'visit_plan',
  'title', r.report_json->>'work_title',
  'customer', r.report_json->>'customer_name',
  'tender_customer', (SELECT t2.customer_name FROM tenders t2 WHERE t2.id = r.tender_id),
  'tender_title', (SELECT t2.tender_title FROM tenders t2 WHERE t2.id = r.tender_id),
  'smeta', r.report_json->'asgard_smeta'->'totals',
  'params', r.report_json->'asgard_smeta'->'params',
  'rows', (SELECT jsonb_agg(x) FROM jsonb_array_elements(r.report_json->'asgard_smeta'->'rows') x
           WHERE x->>'kind' IN ('line','subtotal','rollup')),
  'mtr', r.report_json->'asgard_smeta'->'mtr'
))::text
FROM tender_rp_reviews r WHERE r.tender_id IN ({','.join(str(i) for i in IDS)})
"""
    remote = "/tmp/ex.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=240)
    raw = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("SQL ERR:", e[:500])
    return json.loads(raw or "[]")


def main() -> int:
    data = fetch(connect())
    if not data:
        print("нет данных")
        return 1
    data.sort(key=lambda x: x.get("tid") or 0)
    (OUT.parent).mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"снимок данных: {OUT.with_suffix('.json')}")
    for d in data:
        pos = d.get("positions") or []
        mh = sum(float(p.get("mh") or 0) for p in pos)
        t = d.get("smeta") or {}
        print(f"#{d['tid']}: позиций {len(pos)}, часов {mh:.0f}, "
              f"себест {float(t.get('cost') or 0):,.0f}, цена без НДС {float(t.get('price_no_vat') or 0):,.0f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
