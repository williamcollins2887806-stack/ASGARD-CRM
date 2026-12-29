#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выгрузка локальных фиксов, которых нет на проде (синхронизация 29.12.2026).

Файлы:
  - src/routes/pm-duty.js                — OR rev.calculator_user_id = $1 (РП видит свои просчёты)
  - src/routes/staff-documents.js        — worker_profiles.photo_url по user_id (слияние с прод-версией)
  - src/services/contract-from-document.js — допсоглашение не затирает file_path (CASE scan)
  - src/services/mimir-crm-catalog.gen.js — +34 маршрута Мимира (memory/research/subagent/voice-realtime)
  - migrations/run.js                    — журнал миграций с checksum/git_commit
  - migrations/V572__ocr_scan_interval.sql — исправленный UPDATE (15000 вместо 20)
  - migrations/V577__print_jobs.sql      — файл миграции (таблица уже применена)
  - migrations/V587__work_receipt_plans_paid.sql
  - migrations/V588__work_receipt_plans_vat.sql
"""
import hashlib
import sys
import tarfile
import tempfile
import time
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/routes/pm-duty.js",
    "src/routes/staff-documents.js",
    "src/services/contract-from-document.js",
    "src/services/mimir-crm-catalog.gen.js",
    "migrations/run.js",
    "migrations/V572__ocr_scan_interval.sql",
    "migrations/V577__print_jobs.sql",
    "migrations/V587__work_receipt_plans_paid.sql",
    "migrations/V588__work_receipt_plans_vat.sql",
]


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if not loader:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def main() -> int:
    blobs = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.is_file():
            raise SystemExit(f"missing: {rel}")
        blob = p.read_bytes()
        if not blob:
            raise SystemExit(f"empty: {rel}")
        if b"\xef\xbf\xbd" in blob:
            raise SystemExit(f"U+FFFD в {rel} — стоп")
        blobs[rel] = blob

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45)

    def run(cmd: str, check: bool = True, timeout: int = 300) -> str:
        print(f"$ {cmd[:180]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:2500])
        if err.strip():
            print(err.rstrip()[:1000], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd}")
        return out

    # снимок текущих прод-версий
    snap = f"/root/snapshots/asgard-crm-pre-sync-{STAMP}.tgz"
    existing = " ".join(f for f in FILES)
    run(f"mkdir -p /root/snapshots && cd {REMOTE} && tar -czf {snap} --ignore-failed-read {existing} 2>/dev/null; ls -la {snap}")
    print("snapshot:", snap)

    stage = Path(tempfile.mkdtemp(prefix="sync-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])
    tar_path = Path(tempfile.gettempdir()) / f"sync-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/sync-{STAMP}.tar.gz"
        sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")
    run("chown www-data:www-data " + " ".join(f"{REMOTE}/{r}" for r in FILES) + " 2>/dev/null || true")

    bad = []
    for rel in FILES:
        _, o, _ = ssh.exec_command(f"md5sum {REMOTE}/{rel}", timeout=30)
        got = o.read().decode("utf-8", "replace").strip().split()[0]
        if got != md5(blobs[rel]):
            bad.append((rel, got, md5(blobs[rel])))
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")
    print(f"  OK md5 {len(FILES)} files")

    run(f"node --check {REMOTE}/src/routes/pm-duty.js && node --check {REMOTE}/src/routes/staff-documents.js && node --check {REMOTE}/src/services/contract-from-document.js && node --check {REMOTE}/src/services/mimir-crm-catalog.gen.js && node --check {REMOTE}/migrations/run.js && echo js-syntax-ok")

    run("systemctl restart asgard-crm")
    st = ""
    for _ in range(30):
        time.sleep(2)
        _, o, _ = ssh.exec_command("systemctl is-active asgard-crm", timeout=30)
        st = o.read().decode("utf-8", "replace").strip()
        if st == "active":
            break
    print("service:", st)
    if st != "active":
        raise SystemExit("service not active")
    time.sleep(3)
    run("curl -s -o /dev/null -w 'health:%{http_code}\\n' http://127.0.0.1:3000/api/health")
    run("journalctl -u asgard-crm --since '1 minute ago' --no-pager -o cat | grep -cE 'UnhandledRejection|uncaught|level\":50' || true")

    print("=== DEPLOY OK ===")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
