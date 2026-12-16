#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Колонки tender_rp_reviews на проде + кто закрыл карточки."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402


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

    def run_sql(sql: str, tag: str):
        remote = f"/tmp/{tag}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}",
            timeout=120,
        )
        o = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print("ERR:", e[:400])
        return o

    cols = run_sql(
        "SELECT coalesce(json_agg(column_name ORDER BY ordinal_position), '[]'::json)::text "
        "FROM information_schema.columns WHERE table_name = 'tender_rp_reviews'",
        "cols"
    )
    print("колонки:", json.loads(cols or "[]"))

    # Кто закрыл: ищем любые поля с датой финала.
    rows = run_sql(
        "SELECT coalesce(json_agg(json_build_object("
        "'id', tender_id, 'decision', decision, 'is_final', is_final, "
        "'analysis', to_char(analysis_finalized_at,'DD.MM HH24:MI'), "
        "'analysis_by', analysis_finalized_by_user_id, "
        "'final_by', finalized_by_user_id)), '[]'::json)::text "
        "FROM tender_rp_reviews WHERE tender_id IN (2168,2170,2172,2176,2181,2183,2184,2187,2189,2190)",
        "who"
    )
    for r in sorted(json.loads(rows or "[]"), key=lambda x: x.get("id") or 0):
        print(f"  {r['id']}: {r.get('decision')} | final={r.get('is_final')} | "
              f"анализ {r.get('analysis') or '—'} (кем {r.get('analysis_by') or '—'}) | "
              f"финал кем {r.get('final_by') or '—'}")

    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
