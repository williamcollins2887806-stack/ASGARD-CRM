#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""#2181: полный разбор — позиции, часы, состав, документы."""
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
            print(f"[{tag}] ERR:", e[:400])
        return d

    print("== шапка тендера ==")
    print(q("SELECT t.customer_name || ' | ' || coalesce(t.tender_title,'—') || E'\\n' "
            "|| 'период: ' || coalesce(t.period,'—') || ' | сумма: ' || coalesce(t.estimated_sum::text,'—') "
            "FROM tenders t WHERE t.id=2181;", "t"))

    print("\n== позиции ==")
    d = q("SELECT coalesce(json_agg(json_build_object("
          "'name', p->>'name', 'vol', p->>'volume', 'unit', p->>'unit', 'mh', p->>'mh', "
          "'days', p->>'days', 'people', p->>'people', 'crew_size', p->>'crew_size', "
          "'crew_days', p->>'crew_days', 'norm', p->>'norm_code', 'mode', p->>'labor_mode', "
          "'cat', p->>'category_code', 'meth', p->>'method_code', 'note', left(coalesce(p->>'norm_note',''),200) "
          ")), '[]'::json)::text FROM tender_rp_reviews, "
          "jsonb_array_elements(report_json->'dv_positions') p WHERE tender_id=2181;", "pos")
    for x in json.loads(d or "[]"):
        print(f"\n  {x.get('name')}")
        print(f"      {x.get('vol')} {x.get('unit')} | mh={x.get('mh')} | дней={x.get('days')} | "
              f"people={x.get('people')} | crew={x.get('crew_size')}/{x.get('crew_days')}")
        print(f"      норма={x.get('norm')} | mode={x.get('mode')} | {x.get('cat')}/{x.get('meth')}")
        if x.get("note"):
            print(f"      note: {x['note']}")

    print("\n== бригада ==")
    print(q("SELECT report_json->'analysis_crew'::text FROM tender_rp_reviews WHERE tender_id=2181;", "crew"))

    print("\n== параметры сметы ==")
    print(q("SELECT jsonb_pretty(report_json->'asgard_smeta'->'params')::text "
            "FROM tender_rp_reviews WHERE tender_id=2181;", "par")[:2200])

    print("\n== документы ==")
    print(q("SELECT coalesce(json_agg(json_build_object('id', id, 'name', original_name, "
            "'mime', mime_type, 'ocr', ocr_status, 'len', length(coalesce(ocr_text,'')))), '[]'::json)::text "
            "FROM documents WHERE tender_id=2181;", "docs")[:2500])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
