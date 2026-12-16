#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Гейт: часы ДВ == чел·смены сметы × производительные часы.

Проверяет, что смета платит ровно за те трудозатраты, которые посчитаны
по нормам. Расхождение > 5 % — FAIL: значит состав или срок не соответствуют
объёму работ.

Заодно печатает, как считаются мастер и ИТР:
  ИТР    = срок × 1 смена × ставка ИТР
  Мастер = срок × смены объекта × ставка мастера
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]
LOSS_MIN = 165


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

    sql = ("SELECT coalesce(json_agg(json_build_object("
           "'tid', tender_id, "
           "'mh', (SELECT coalesce(sum((p->>'mh')::numeric),0) "
           "        FROM jsonb_array_elements(report_json->'dv_positions') p), "
           "'roles', report_json->'analysis_crew'->'roles', "
           "'p', report_json->'asgard_smeta'->'params', "
           "'t', report_json->'asgard_smeta'->'totals', "
           "'rows', (SELECT jsonb_agg(jsonb_build_object('code', r->>'code', 'qty', r->>'qty', "
           "                          'price', r->>'price', 'sum', r->>'sum')) "
           "         FROM jsonb_array_elements(report_json->'asgard_smeta'->'rows') r "
           "         WHERE r->>'section'='A' AND r->>'kind'='line')"
           ")), '[]'::json)::text "
           f"FROM tender_rp_reviews WHERE tender_id IN ({','.join(str(i) for i in IDS)})")
    remote = "/tmp/pa.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180)
    data = json.loads(out.read().decode("utf-8", "replace").strip() or "[]")
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("SQL ERR:", e[:400])

    ok = 0
    bad = []
    print(f"{'tid':>5} {'часы':>7} {'дн':>4} {'раб':>4} {'см':>3} {'ёмк.сметы':>10} "
          f"{'откл':>7} {'ИТР':>6} {'Мастер':>7} {'Рабочий':>9}")
    for d in sorted(data, key=lambda x: x.get("tid") or 0):
        p = d.get("p") or {}
        t = d.get("t") or {}
        mh = float(d.get("mh") or 0)
        days = float(p.get("work_days") or 0)
        workers = float(p.get("workers_per_shift") or 0)
        masters = float(p.get("masters_per_shift") or 0)
        shifts = float(p.get("shifts_per_day") or 1)
        shift_h = float(p.get("shift_hours") or 12)
        h_net = max(1.0, shift_h - LOSS_MIN / 60) * shifts
        # Исполнители = ВСЕ роли, кроме ИТР/мастер/ОТ/ПТО. Раньше брались
        # только `workers_per_shift` (слесари), и сварщик не учитывался:
        # #2181 показывал 337 ч при 421 (4 слесаря + 1 сварщик).
        exec_roles_n = sum(float(r.get("count") or 0) for r in (d.get("roles") or [])
                           if str(r.get("role_code")) not in ("itr", "master", "safety", "pto"))
        if exec_roles_n > 0:
            workers = exec_roles_n
        need = workers * days * h_net
        dev = (need - mh) / mh * 100 if mh else 0
        itr = sum(float(r.get("sum") or 0) for r in (d.get("rows") or [])
                  if str(r.get("code")) == "A1")
        mst = sum(float(r.get("sum") or 0) for r in (d.get("rows") or [])
                  if str(r.get("code")) == "A2")
        wrk = sum(float(r.get("sum") or 0) for r in (d.get("rows") or [])
                  if str(r.get("code")) == "A3")
        flag = "OK" if abs(dev) <= 5 else "FAIL"
        if flag == "OK":
            ok += 1
        else:
            bad.append((d.get("tid"), mh, need, dev))
        print(f"{d.get('tid'):>5} {mh:>7.0f} {days:>4.0f} {workers:>4.0f} {shifts:>3.0f} "
              f"{need:>10.0f} {dev:>6.1f}% {itr:>6,.0f} {mst:>7,.0f} {wrk:>9,.0f}  {flag}")

    print(f"\nИТОГ: {ok}/{len(IDS)} — часы ДВ сходятся с составом и сроком (±5 %)")
    if bad:
        print("РАСХОЖДЕНИЯ:")
        for tid, mh, need, dev in bad:
            print(f"  #{tid}: часы {mh:.0f}, состав закрывает {need:.0f} ({dev:+.1f} %)")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
