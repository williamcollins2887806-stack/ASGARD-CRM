#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Схема справочника норм и категории — для добавления корректных норм."""
from __future__ import annotations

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
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
        d = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{tag}] ERR:", e[:400])
        return d

    print("== колонки work_norm_rates ==")
    print(q("SELECT string_agg(column_name||':'||data_type, ' | ' ORDER BY ordinal_position) "
            "FROM information_schema.columns WHERE table_name='work_norm_rates';", "c1"))
    print("\n== CHECK на calc_kind ==")
    print(q("SELECT pg_get_constraintdef(oid) FROM pg_constraint "
            "WHERE conrelid='work_norm_rates'::regclass AND contype='c';", "c2"))
    print("\n== категории ==")
    print(q("SELECT code||' — '||name FROM work_norm_categories WHERE is_active ORDER BY code;", "c3"))
    print("\n== нормы для ёмкостей/откачки/перевозки ==")
    print(q("SELECT code||' | '||name||' | '||calc_kind||' | '||unit "
            "FROM work_norm_rates WHERE code ~* '(vessel|pump|transport|откач)' ORDER BY code;", "c4"))
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
