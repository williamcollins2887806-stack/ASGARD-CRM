#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сверка часов ДВ с составом и сметой (построчно, простой SQL)."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]
SQL = f"""
SELECT tender_id,
       report_json->'asgard_smeta'->'params'->>'work_days',
       report_json->'asgard_smeta'->'params'->>'workers_per_shift',
       report_json->'asgard_smeta'->'params'->>'masters_per_shift',
       report_json->'asgard_smeta'->'params'->>'shifts_per_day',
       report_json->'asgard_smeta'->'params'->>'man_hours',
       report_json->'asgard_smeta'->'totals'->>'person_shifts',
       report_json->'asgard_smeta'->'totals'->>'man_hours',
       round((report_json->'asgard_smeta'->'totals'->>'cost')::numeric, 0),
       (SELECT count(*) FROM jsonb_array_elements(report_json->'dv_positions')),
       (SELECT count(*) FROM jsonb_array_elements(coalesce(report_json->'analysis_crew'->'roles','[]'::jsonb)))
FROM tender_rp_reviews WHERE tender_id IN ({','.join(str(i) for i in IDS)})
ORDER BY tender_id;
"""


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
    remote = "/tmp/p2.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(SQL)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -F '|' -f {remote}; rm -f {remote}", timeout=180)
    raw = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("SQL ERR:", e[:500])
    print(f"{'tid':>5} {'дн':>4} {'раб':>4} {'мс':>3} {'см':>3} {'mh_пар':>8} "
          f"{'чел·см':>7} {'mh_см':>7} {'себест':>11} {'поз':>4} {'рол':>4}")
    for line in raw.splitlines():
        f = line.split("|")
        if len(f) < 12:
            print("  RAW:", line[:200])
            continue
        tid, days, w, m, sh, mhp, psh, mhs, cost, npos, nroles = f[:11]
        print(f"{tid:>5} {days or '—':>4} {w or '—':>4} {m or '—':>3} {sh or '—':>3} "
              f"{float(mhp or 0):>8.0f} {float(psh or 0):>7.0f} {float(mhs or 0):>7.0f} "
              f"{float(cost or 0):>11,.0f} {npos:>4} {nroles:>4}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
