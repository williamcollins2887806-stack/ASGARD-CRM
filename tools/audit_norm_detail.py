#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Детальный разбор норм, применённых в 8 тендерах: арифметика и пригодность.

Проверяем каждую применённую норму:
  • объём / выработка = смены; смены × часы = чел·ч (или mh_per_unit × объём);
  • подходит ли норма к виду работы (это главное: норма ёмкости на «перевозку»
    даёт ложные часы);
  • попадают ли в часы только исполнители.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

CODES = [
    "vessel_mh_per_m3", "blast_mh_100m2", "tubes_min_per_tube",
    "expert_mount_mount_i7xo6t", "expert_mount_mount_i7vlb3",
    "tubes_per_shift_gdo", "tubes_per_shift_gmo", "tubes_chem_100",
    "pipe_gdo_by_dn_shift", "pipe_hydro_lm", "weld_joint_shift",
    "flange_joint_shift", "mount_to_shift", "cutting_m_shift",
    "vessel_days_per_100m3",
]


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

    codes_sql = ",".join("'" + c + "'" for c in CODES)
    sql = (
        "SELECT coalesce(json_agg(json_build_object("
        "'code', code, 'name', name, 'unit', unit, 'calc_kind', calc_kind, "
        "'basis', basis, 'params', params_json, 'notes', coalesce(notes,''), "
        "'rate_loose', rate_loose, 'rate_medium', rate_medium, 'rate_hard', rate_hard)), '[]'::json)::text "
        f"FROM work_norm_rates WHERE code IN ({codes_sql})"
    )
    remote = "/tmp/norm_detail.sql"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(sql)
    _, out, err = ssh.exec_command(
        f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=180
    )
    data = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("ERR:", e[:300])
    norms = json.loads(data or "[]")

    for n in norms:
        p = n.get("params") or {}
        if isinstance(p, str):
            try:
                p = json.loads(p)
            except Exception:
                p = {}
        print(f"\n--- {n.get('code')}  ({n.get('calc_kind')}, {n.get('unit')})")
        print(f"    {n.get('name')}")
        print(f"    basis: {str(n.get('basis'))[:110]}")
        print(f"    ставки: loose={n.get('rate_loose')} medium={n.get('rate_medium')} hard={n.get('rate_hard')}")
        keys = [k for k in p.keys() if k not in ('gesn', 'base_value')]
        if keys:
            print(f"    params: " + ", ".join(f"{k}={json.dumps(p[k], ensure_ascii=False)[:70]}" for k in keys[:6]))
        if p.get("gesn"):
            print(f"    ГЭСН: {p['gesn']}")
        notes = str(n.get("notes") or "").replace("\n", " ")
        if notes:
            print(f"    notes: {notes[:260]}")

    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
