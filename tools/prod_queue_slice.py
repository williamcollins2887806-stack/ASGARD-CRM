#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Срез состояния дежурной очереди на проде: что уже закрыто, что пусто."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

SQL = r"""
SELECT t.id,
       t.registry_no,
       left(coalesce(t.customer_name,''), 34) AS customer,
       r.decision,
       to_char(r.analysis_finalized_at, 'DD.MM HH24:MI') AS analysis_closed,
       CASE WHEN r.is_final THEN 'final' ELSE '-' END AS fin,
       jsonb_array_length(coalesce((r.report_json::jsonb)->'dv_positions','[]'::jsonb)) AS pos,
       coalesce((r.report_json::jsonb)->'analysis_crew'->>'work_days','-') AS days,
       coalesce(r.work_price,0) AS work_price
  FROM tenders t
  JOIN tender_rp_reviews r ON r.tender_id = t.id
 WHERE t.id IN (2168,2181,2190,2183,2189,2184,2176,2172,2187,2170)
   AND t.deleted_at IS NULL
 ORDER BY t.id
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
    ssh.connect("92.242.61.184", username="root", pkey=key,
                timeout=25, banner_timeout=25, auth_timeout=25)

    remote_sql = "/tmp/queue_slice.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote_sql, "w") as f:
            f.write(SQL)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -AF ' | ' -P pager=off -f {remote_sql}; rm -f {remote_sql}",
        timeout=120,
    )
    print(out.read().decode("utf-8", "replace"))
    e = err.read().decode("utf-8", "replace")
    if e.strip():
        print("STDERR:", e[:500])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
