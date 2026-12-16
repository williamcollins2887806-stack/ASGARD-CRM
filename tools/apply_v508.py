#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Применить V508 на прод и проверить нормы.

Скрипт делает три вещи:
  1. Заливает migrations/V508__work_norms_pump_transport_demount.sql во временный
     файл на сервере и применяет через psql (в транзакции самого SQL-файла).
  2. Пишет запись в журнал public.migrations — иначе migrate:status покажет
     миграцию непримененной и следующий полный прогон попробует её снова.
  3. Печатает проверку: новые нормы на месте, старые выключены, методы vessels
     разделены.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

MIGRATION = "V508__work_norms_pump_transport_demount.sql"
LOCAL = Path(__file__).resolve().parent.parent / "migrations" / MIGRATION


def main() -> int:
    if not LOCAL.exists():
        print("нет файла", LOCAL)
        return 1
    sql = LOCAL.read_bytes()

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

    remote = "/root/mig_V508.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "wb") as f:
            f.write(sql)

    env = "PGPASSWORD=123456789"
    cmd = (
        f"{env} psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f {remote} 2>&1 | tail -20; "
        f"{env} psql -U asgard -d asgard_crm -tA -c \"INSERT INTO migrations (name, source) "
        f"VALUES ('{MIGRATION}', 'agent-v508') ON CONFLICT DO NOTHING;\" 2>&1 | tail -3; "
        f"rm -f {remote}"
    )
    _, out, err = ssh.exec_command(cmd, timeout=300)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    print("=== apply ===")
    print(o.strip()[:2000])
    if e.strip():
        print("STDERR:", e.strip()[:600])

    check = """
SELECT 'норм всего: ' || count(*) FROM work_norm_rates;
SELECT 'новые нормы:' ;
SELECT code || ' | ' || name || ' | ' || rate_medium || ' | active=' || is_active
FROM work_norm_rates
WHERE code IN ('vessel_pump_mh_per_m3','vessel_pickup_mh_per_m3',
               'demount_steel_stairs_gesnr','demount_steel_cover_gesn',
               'demount_steel_platform_analog','demount_steel_stairs_analog',
               'tubes_min_per_tube_magnetite','expert_mount_mount_i7xo6t',
               'expert_mount_mount_i7vlb3')
ORDER BY code;
SELECT 'методы vessels: ' || string_agg(m->>'code', ', ')
FROM work_norm_categories, jsonb_array_elements(methods_json) m
WHERE code='vessels';
"""
    r2 = "/tmp/v508check.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(r2, "w") as f:
            f.write(check)
    _, out, _ = ssh.exec_command(
        f"{env} psql -U asgard -d asgard_crm -tA -f {r2}; rm -f {r2}", timeout=120)
    print("\n=== проверка ===")
    print(out.read().decode("utf-8", "replace").strip())
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
