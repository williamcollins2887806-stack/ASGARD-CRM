#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Применить V509 (нормы арматуры) и записать в журнал."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

MIGRATION = "V509__work_norms_valves_fer.sql"
LOCAL = Path(__file__).resolve().parent.parent / "migrations" / MIGRATION

CHECK = """
SELECT code || ' | ' || rate_medium || ' | by_dn=' ||
       coalesce((params_json->'by_diameter')::text, '—')
FROM work_norm_rates
WHERE code IN ('valve_install_mh_per_dn','valve_remove_mh_per_dn',
               'flange_install_mh_per_dn','valve_assembly_dn800_mh')
ORDER BY code;
SELECT 'методы mount: ' || (
  SELECT string_agg(m->>'code', ', ') FROM work_norm_categories c,
         jsonb_array_elements(c.methods_json) m WHERE c.code='mount');
"""


def main() -> int:
    if not LOCAL.exists():
        print("нет файла", LOCAL)
        return 1
    data = LOCAL.read_bytes()
    txt = data.decode("utf-8", "replace")
    if txt.count("\ufffd") or sum(txt.count(c) for c in ("╨", "╤", "╥")):
        raise SystemExit("кодировка битая — не применяю")
    print(f"файл {MIGRATION}: {len(data)} b, кодировка OK")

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

    with ssh.open_sftp() as sftp:
        with sftp.open("/root/mig_v509.sql", "wb") as f:
            f.write(data)

    env = "PGPASSWORD=123456789"
    _, out, err = ssh.exec_command(
        f"{env} psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f /root/mig_v509.sql 2>&1 | tail -12; "
        f"{env} psql -U asgard -d asgard_crm -tA -c \"INSERT INTO migrations (name, source, applied_by) "
        f"VALUES ('{MIGRATION}','manual','asgard') ON CONFLICT DO NOTHING;\" 2>&1 | tail -2; "
        f"rm -f /root/mig_v509.sql",
        timeout=300)
    print("=== apply ===")
    print(out.read().decode("utf-8", "replace").strip()[:1500])
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("STDERR:", e[:500])

    with ssh.open_sftp() as sftp:
        with sftp.open("/tmp/v509chk.sql", "w") as f:
            f.write(CHECK)
    _, out, _ = ssh.exec_command(f"{env} psql -U asgard -d asgard_crm -tA -f /tmp/v509chk.sql; rm -f /tmp/v509chk.sql",
                                 timeout=120)
    print("\n=== проверка ===")
    print(out.read().decode("utf-8", "replace").strip())
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
