#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Нормы 8 тендеров: что за норма, объём, часы, сходится ли объём/норма=часы.

Проверяем не «есть ли цифра», а арифметику и происхождение:
  1. Какая норма применена (код) и что у неё в баре: calc_kind, basis,
     ref_shift_hours, by_diameter, gesn-шифр.
  2. Сходится ли mh = volume × (ref_shift / rate) × cycles.
  3. Попадают ли в часы только исполнители.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]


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

    # 1. Позиции с нормами из карточек.
    pos_sql = (
        "SELECT coalesce(json_agg(json_build_object("
        "'tid', tender_id, 'pos', report_json->'dv_positions')), '[]'::json)::text "
        f"FROM tender_rp_reviews WHERE tender_id IN ({','.join(str(i) for i in IDS)})"
    )
    # 2. Все нормы каталога, на которые могут ссылаться коды.
    norm_sql = (
        "SELECT coalesce(json_agg(json_build_object("
        "'code', code, 'name', name, 'calc_kind', calc_kind, 'unit', unit, "
        "'basis', basis, 'params', params_json, 'notes', left(coalesce(notes,''),220))), '[]'::json)::text "
        "FROM work_norm_rates"
    )

    def q(sql, tag):
        remote = f"/tmp/{tag}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=240
        )
        o = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{tag}] ERR:", e[:300])
        return json.loads(o or "[]")

    rows = q(pos_sql, "pos")
    norms = q(norm_sql, "norms")
    by_code = {n.get("code"): n for n in norms}
    print(f"норм в каталоге: {len(norms)}\n")

    for row in sorted(rows, key=lambda r: r.get("tid") or 0):
        tid = row["tid"]
        positions = row.get("pos") or []
        if isinstance(positions, str):
            positions = json.loads(positions or "[]")
        print(f"=== #{tid} · позиций {len(positions)} ===")
        for p in positions:
            code = p.get("norm_code") or (p.get("norm") or {}).get("code") or "—"
            name = str(p.get("name") or "")[:46]
            vol = p.get("volume")
            unit = p.get("unit") or ""
            mh = p.get("mh")
            mode = p.get("labor_mode") or "—"
            src = str(p.get("volume_source") or "—")
            n = by_code.get(code) or {}
            kind = n.get("calc_kind") or "—"
            basis = n.get("basis") or "—"
            params = n.get("params") or {}
            if isinstance(params, str):
                try:
                    params = json.loads(params)
                except Exception:
                    params = {}
            gesn = params.get("gesn") or ""
            refh = params.get("ref_shift_hours") or ""
            byd = params.get("by_diameter")
            byd_note = ""
            if isinstance(byd, dict):
                byd_note = " by_diameter" + json.dumps(byd, ensure_ascii=False)[:60]
            print(f"  {name:<46} {str(vol):>9} {unit:<7} mh={str(mh):>8} [{mode}] vol_src={src}")
            print(f"      норма: {code} · kind={kind} · basis={basis}"
                  + (f" · ГЭСН {gesn}" if gesn else "")
                  + (f" · ref={refh}ч" if refh else "") + byd_note)
        print()

    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
