#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2181: позиции, документы, упоминания диаметров и веса арматуры."""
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

    print("=== заголовок тендера ===")
    print(q("SELECT tender_title || ' | ' || customer_name FROM tenders WHERE id=2181;", "t"))

    print("\n=== позиции ДВ ===")
    d = q("SELECT coalesce(json_agg(json_build_object('n', p->>'name', 'v', p->>'volume', "
          "'u', p->>'unit', 'mh', p->>'mh', 'cat', p->>'category_code', 'meth', p->>'method_code', "
          "'diam', p->>'diameter_mm', 'norm', p->>'norm_code')), '[]'::json)::text "
          "FROM tender_rp_reviews, jsonb_array_elements(report_json->'dv_positions') p "
          "WHERE tender_id=2181;", "p")
    for x in json.loads(d or "[]"):
        print(f"  {str(x.get('n'))[:56]:<56} {x.get('v')} {x.get('u')} mh={x.get('mh')} "
              f"cat={x.get('cat')}/{x.get('meth')} D={x.get('diam')}")

    print("\n=== документы ===")
    d = q("SELECT coalesce(json_agg(json_build_object('id', id, 'name', original_name, "
          "'len', length(coalesce(ocr_text,'')))), '[]'::json)::text "
          "FROM documents WHERE tender_id=2181 ORDER BY id;", "doc")
    docs = json.loads(d or "[]")
    for x in docs:
        print(f"  [{x.get('id')}] {str(x.get('name'))[:64]} ocr={x.get('len')}")

    print("\n=== упоминания веса / диаметра / чьи задвижки ===")
    d = q("SELECT coalesce(json_agg(json_build_object('id', id, 'name', original_name, "
          "'frag', substring(ocr_text from '.{0,150}(масса|вес|кг|заказчик|поставк|Ду|ДУ|800).{0,150}'))), '[]'::json)::text "
          "FROM documents WHERE tender_id=2181 AND ocr_text ~* '(масса|вес|кг|заказчик|поставк)';", "m")
    for x in json.loads(d or "[]")[:5]:
        print(f"\n[{x.get('id')}] {x.get('name')}")
        print("  ...", str(x.get("frag"))[:300])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
