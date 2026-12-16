#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка прода изнутри: версия, роут запроса, отдача новых ассетов."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

CMDS = [
    ("версия", "curl -s http://127.0.0.1:3000/api/version"),
    ("rp_doc_request.js", "curl -s -o /dev/null -w '%{http_code} %{size_download}' http://127.0.0.1:3000/assets/js/rp_doc_request.js"),
    ("rp-doc-request.css", "curl -s -o /dev/null -w '%{http_code} %{size_download}' http://127.0.0.1:3000/assets/css/rp-doc-request.css"),
    ("роут prefill (401=живой)", "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/tenders/1/doc-request/prefill"),
    ("таблица V506", "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc \"SELECT count(*) FROM tender_doc_requests\""),
    ("версия в index", "curl -s http://127.0.0.1:3000/ | grep -o 'rp_doc_request.js?v=[0-9.]*' | head -1"),
    ("sticky KPI в отчёте", "grep -c 'renderStickyKpi' /var/www/asgard-crm/public/assets/js/rp_review_modal.js"),
    ("прогресс в просчёте", "grep -c 'renderChromeProgress' /var/www/asgard-crm/public/assets/js/rp_calc_modal.js"),
    ("ошибки в журнале", "journalctl -u asgard-crm -n 80 --no-pager | grep -ci 'Unhandled\\|FATAL\\|Cannot find module' || echo 0"),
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
    ssh.connect("92.242.61.184", username="root", pkey=key,
                timeout=25, banner_timeout=25, auth_timeout=25)
    for label, cmd in CMDS:
        _, out, _ = ssh.exec_command(cmd, timeout=90)
        print(f"  {label:28} {out.read().decode('utf-8', 'replace').strip()}")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
