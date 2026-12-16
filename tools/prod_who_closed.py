#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Кто и когда закрыл карточку: проверка, что просчёты не закрыты мной."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

SQL = (
    "SELECT coalesce(json_agg(json_build_object("
    "'id', tender_id, 'decision', decision, 'final', is_final, "
    "'analysis_closed', to_char(analysis_finalized_at,'DD.MM HH24:MI'), "
    "'final_closed', to_char(finalized_at,'DD.MM HH24:MI'), "
    "'closed_by', finalized_by_user_id)), '[]'::json)::text "
    "FROM tender_rp_reviews WHERE tender_id IN (2168,2170,2172,2176,2181,2183,2184,2187,2189,2190)"
)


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
    remote = "/tmp/who_closed.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(SQL)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120
    )
    data = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace")
    if e.strip():
        print("ERR:", e[:400])
    rows = json.loads(data or "[]")
    for r in sorted(rows, key=lambda x: x.get("id") or 0):
        flag = 'ЗАКРЫТ' if r.get("final") else ('анализ' if r.get("analysis_closed") else 'открыт')
        print(f"  {r['id']}: {r.get('decision')} | {flag} | анализ {r.get('analysis_closed') or '—'} "
              f"| финал {r.get('final_closed') or '—'} | кем {r.get('closed_by') or '—'}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
