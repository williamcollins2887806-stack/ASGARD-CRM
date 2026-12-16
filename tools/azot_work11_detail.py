#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Детали работы №11 (Азот 901Г): payload, состав, расходы, документы."""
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

    def q(sql, tag):
        remote = f"/tmp/{tag}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180)
        d = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{tag}] ERR:", e[:300])
        return d

    print("=== work 11: payload_json ===")
    print(q("SELECT coalesce(payload_json::text,'{}') FROM works WHERE id=11;", "p")[:2500])

    print("\n=== work 11: описание и примечания ===")
    print(q("SELECT 'desc: ' || coalesce(description,'—') || E'\\nnotes: ' || coalesce(notes,'—') "
            "|| E'\\ncity: ' || coalesce(city,'—') || ' | created: ' || coalesce(created_at::text,'—') "
            "|| E'\\nstart_plan: ' || coalesce(start_plan::text,'—') "
            "|| ' | end_plan: ' || coalesce(end_plan::text,'—') "
            "|| ' | start_fact: ' || coalesce(start_fact::text,'—') "
            "|| ' | end_fact: ' || coalesce(end_fact::text,'—') FROM works WHERE id=11;", "d"))

    print("\n=== расходы по работе 11 (по статьям) ===")
    print(q("SELECT string_agg(table_name, ', ') FROM information_schema.tables "
            "WHERE table_schema='public' AND (table_name LIKE '%expense%' OR table_name LIKE '%work_exp%');", "tbl"))

    print("\n=== документы работы 11 ===")
    print(q("SELECT coalesce(string_agg(id || ':' || coalesce(original_name,'') || '(' || "
            "length(coalesce(ocr_text,'')) || ')', E'\\n'), '—') "
            "FROM documents WHERE work_id = 11 ORDER BY id;", "docs"))

    print("\n=== тендер 19: что в estimated_sum и детали ===")
    print(q("SELECT 'est: ' || coalesce(estimated_sum::text,'—') || ' | period: ' || coalesce(period,'—') "
            "|| ' | status: ' || coalesce(tender_status,'—') || ' | deadline: ' || coalesce(deadline::text,'—') "
            "|| E'\\ncomment_dir: ' || coalesce(comment_dir,'—') FROM tenders WHERE id=19;", "t"))
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
