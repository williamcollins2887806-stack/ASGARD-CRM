#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Категории/методы норм и что стоит в позициях 2168/2189."""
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
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tA -f {remote}; rm -f {remote}", timeout=120)
        d = out.read().decode("utf-8", "replace").strip()
        e = err.read().decode("utf-8", "replace").strip()
        if e:
            print(f"[{tag}] ERR:", e[:400])
        return d

    print("== колонки work_norm_categories ==")
    print(q("SELECT string_agg(column_name, ',' ORDER BY ordinal_position) "
            "FROM information_schema.columns WHERE table_name='work_norm_categories';", "cc"))
    print("\n== категории ==")
    print(q("SELECT code||' | '||coalesce(title,code) FROM work_norm_categories ORDER BY code;", "cat"))
    print("\n== методы ==")
    print(q("SELECT string_agg(DISTINCT category_code||'/'||method_code, ', ') FROM work_norm_rates;", "meth"))
    print("\n== позиции 2168: категория/метод ==")
    d = q("SELECT coalesce(json_agg(json_build_object('name', p->>'name', "
          "'cat', p->>'category_code', 'meth', p->>'method_code', 'unit', p->>'unit', "
          "'vol', p->>'volume', 'mh', p->>'mh')), '[]'::json)::text "
          "FROM tender_rp_reviews, jsonb_array_elements(report_json->'dv_positions') p WHERE tender_id=2168;", "p2168")
    for x in json.loads(d or "[]"):
        print(f"  {str(x.get('name'))[:52]:<52} cat={x.get('cat')} meth={x.get('meth')} {x.get('vol')} {x.get('unit')} mh={x.get('mh')}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
