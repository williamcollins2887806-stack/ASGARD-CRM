#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выкатка «Часы офиса» (кольцо-светофор + табель → график) shell 20.28.657.

Везём ТОЛЬКО файлы этой задачи. В дереве есть чужие правки (face-id, doc-hub,
db.js, sla.js) — их не трогаем.
"""
from __future__ import annotations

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
import paramiko  # noqa: E402
import shell_guard  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.657"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/services/office-hours.js",
    "src/routes/office-attendance.js",
    "src/routes/data.js",
    "public/assets/js/office_schedule.js",
    "public/assets/css/office-schedule.css",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
]

MARKERS = [
    ("src/services/office-hours.js", "PRESENCE_STATUSES", "статусы присутствия"),
    ("src/services/office-hours.js", "tabelMarkToStatus", "маппинг табеля"),
    ("src/routes/office-attendance.js", "loadTabelMarks", "загрузка табеля"),
    ("src/routes/data.js", "'мед'", "статус мед"),
    ("public/assets/js/office_schedule.js", "hcRingColor", "цвет кольца"),
    ("public/assets/js/office_schedule.js", "hcRatingHtml", "рейтинг"),
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"shell {VER}"),
]


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def md5b(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def main() -> int:
    for rel in FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label or needle}")
        print(f"  OK {label or needle}")

    print("\n=== SHELL GUARD ===")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 8):
        try:
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45,
                        banner_timeout=90, auth_timeout=90)
            print(f"ssh: connected (attempt {attempt})")
            break
        except Exception as e:
            print(f"ssh: attempt {attempt} failed: {e}")
            if attempt == 7:
                raise SystemExit("ssh: cannot connect")
            time.sleep(5)

    def run(cmd, check=True, timeout=600):
        print(f"$ {cmd[:230]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:4000])
        if err.strip():
            print(err.rstrip()[:1200], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd[:130]}")
        return out

    sftp = ssh.open_sftp()

    print("\n=== 1. SNAPSHOT ===")
    snap = f"/root/snapshots/asgard-hours-ring-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} {' '.join(FILES)} 2>/dev/null || true", check=False)
    run(f"ls -lh {snap}", check=False)

    print("\n=== 2. tar + scp ===")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-hours-ring-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(str(ROOT / rel), arcname=rel.replace("\\", "/"))
    remote_tar = f"/tmp/asgard-hours-ring-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")

    print("\n=== 3. MD5 ===")
    for rel in FILES:
        local_md5 = md5b((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            remote_md5 = md5b(rf.read())
        ok = local_md5 == remote_md5
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}")
        if not ok:
            raise SystemExit(f"md5 mismatch: {rel}")

    print("\n=== 4. node --check ===")
    run(f"cd {REMOTE} && node --check src/services/office-hours.js && "
        f"node --check src/routes/office-attendance.js && "
        f"node --check src/routes/data.js && "
        f"node --check public/assets/js/office_schedule.js && echo SYNTAX_OK")

    print("\n=== 5. RESTART + HEALTH ===")
    run("systemctl restart asgard-crm")
    healthy = False
    for i in range(1, 16):
        time.sleep(2)
        code = run("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
                   check=False).strip()
        print(f"  health try {i}: {code}")
        if code == "200":
            healthy = True
            break
    run("systemctl is-active asgard-crm")
    if not healthy:
        raise SystemExit(f"ABORT: health не 200. Откат: tar -xzf {snap} -C {REMOTE}")

    print("\n=== 6. PROD MARKERS ===")
    run(f"grep -c 'hcRingColor' {REMOTE}/public/assets/js/office_schedule.js")
    run(f"grep -c 'PRESENCE_STATUSES' {REMOTE}/src/services/office-hours.js")
    run(f"grep -c 'loadTabelMarks' {REMOTE}/src/routes/office-attendance.js")
    run(f"grep -o \"SHELL_VERSION = '[0-9.]*'\" {REMOTE}/public/sw.js | head -1")

    print("\n=== 7. ЧУЖОЕ НЕ ТРОНУТО ===")
    run(f"md5sum {REMOTE}/src/services/counterparty-name.js | cut -c1-12", check=False)
    run(f"md5sum {REMOTE}/public/assets/js/db.js | cut -c1-12", check=False)

    sftp.close()
    ssh.close()
    print(f"\n═══ DONE {VER}. snapshot: {snap} ═══")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
