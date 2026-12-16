#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Цены для МТР 8 тендеров из price_records (1462 записи факта).

Логика: берём наименования позиций МТР и ищем совпадения по ключевым словам
в истории цен. Ничего не выдумываем: если совпадения нет — позиция остаётся
без цены и попадает в отчёт как «требует КП».

Ключевые слова подобраны по фактическим названиям МТР из аудита.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

# Что искать в истории цен: (ключ, регексп по item_name в price_records)
SEARCH = [
    ("электроды", r"электрод"),
    ("круги отрезные", r"круг\w*\s*(отрезн|шлифов)|диск\w*\s*отрезн"),
    ("прокладки", r"прокладк"),
    ("крепеж", r"крепёж|крепеж|болт|гайк|шпильк"),
    ("СИЗ", r"сиз|спецодежд|каск|перчатк|очки|респиратор"),
    ("газоанализатор", r"газоанализатор"),
    ("светильник", r"светильник|фонар"),
    ("вентилятор", r"вентилятор"),
    ("насос", r"насос"),
    ("задвижка", r"задвижк|затвор\w*\s*дисков"),
    ("ёмкость", r"ёмкост|емкост|бочк|резервуар|тара"),
    ("реагент", r"реагент|хими|ингибитор|раствор"),
    ("вентиль", r"вентиль|клапан|арматур"),
    ("ветошь", r"ветошь|обтир|тряпк"),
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

    result = {}
    for label, rx in SEARCH:
        sql = (
            "SELECT coalesce(json_agg(json_build_object("
            "'name', item_name, 'price', unit_price, 'unit', unit, "
            "'supplier', supplier_name, 'at', to_char(recorded_at,'YYYY-MM-DD')) ORDER BY recorded_at DESC), "
            "'[]'::json)::text FROM ("
            f"SELECT * FROM price_records WHERE item_name ~* '{rx}' "
            "AND unit_price > 0 ORDER BY recorded_at DESC LIMIT 5) s"
        )
        remote = "/tmp/pr.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote, "w") as f:
                f.write(sql)
        _, out, err = ssh.exec_command(
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120
        )
        o = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{label}] ERR:", e[:160])
            continue
        try:
            rows = json.loads(o or "[]")
        except Exception:
            rows = []
        result[label] = rows
        print(f"\n{label}: {len(rows)} совпадений")
        for r in rows[:3]:
            print(f"    {str(r.get('name'))[:50]:<50} {r.get('price')} ₽/{r.get('unit') or '—'} "
                  f"({r.get('supplier') or '—'}, {r.get('at') or '—'})")

    out_path = Path(__file__).resolve().parents[1] / "tmp" / "mtr-price-candidates.json"
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n→", out_path)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
