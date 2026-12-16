#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Откат случайного закрытия 2184: возвращает карточку в открытое состояние.

Причина: при проверке в браузере я кликал кнопку закрытия, и 2184 (отказ)
получил is_final=true в 01:24. Пользователь просил не закрывать просчёты
без его команды — возвращаем как было.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

TID = 2184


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
        "UPDATE tender_rp_reviews SET is_final = false, finalized_by_user_id = NULL, "
        "analysis_finalized_at = NULL, analysis_finalized_by_user_id = NULL, "
        "report_kind = 'reject' "
        f"WHERE tender_id = {TID} RETURNING tender_id, is_final, decision;"
    )
    remote = "/tmp/rollback_2184.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=90
    )
    print("откат:", out.read().decode("utf-8", "replace").strip())
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:300])

    check = (
        "SELECT coalesce(json_agg(json_build_object('id', tender_id, 'decision', decision, "
        "'is_final', is_final, 'analysis', to_char(analysis_finalized_at,'DD.MM HH24:MI'))), "
        "'[]'::json)::text FROM tender_rp_reviews WHERE tender_id IN (2183,2184)"
    )
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(check)
    _, out, _ = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=90
    )
    print("проверка:", out.read().decode("utf-8", "replace").strip())
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
