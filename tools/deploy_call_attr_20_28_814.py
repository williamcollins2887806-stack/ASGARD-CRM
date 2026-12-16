#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: атрибуция звонков (mobile answered_by + журнал talker), shell 20.28.814.

#3368 Хосе без answered_by; журнал показывал клиента как сотрудника на исходящих;
missed → «Асгард-сервис»; xferAtSec относительно started_at.
"""
from __future__ import annotations

import hashlib
import subprocess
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
VER = "20.28.814"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

TAR_FILES = [
    "src/pbx/call-lifecycle.js",
    "src/pbx/recording.js",
    "src/routes/telephony.js",
    "public/assets/js/telephony.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js shell {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index shell {VER}"),
    ("src/pbx/call-lifecycle.js", "backfillAnsweredFromSingleRing", "backfill helper"),
    ("src/pbx/recording.js", "backfillAnsweredFromSingleRing", "recording calls backfill"),
    ("src/routes/telephony.js", "COALESCE(ch.answered_by, ch.user_id)", "journal talker join"),
    ("public/assets/js/telephony.js", "Асгард-сервис", "missed label"),
    ("public/assets/js/telephony.js", "atMs - callStartMs", "xfer relative sec"),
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


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def main() -> int:
    for rel in TAR_FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label}")
        print(f"  OK {label}")

    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    lv = ROOT / "tests" / "reports" / ".last-verified"
    lv.write_text(head + "\n", encoding="utf-8")
    print(f"[verify] .last-verified <- {head[:12]}")

    print("=== SHELL GUARD ===")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 8):
        try:
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45, banner_timeout=90, auth_timeout=90)
            print(f"ssh: connected (attempt {attempt})")
            break
        except Exception as e:
            print(f"ssh: attempt {attempt} failed: {e}")
            if attempt == 7:
                raise SystemExit("ssh: cannot connect")
            time.sleep(5)

    def run(cmd, check=True, timeout=600):
        print(f"$ {cmd[:240]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:4000])
        if err.strip():
            print(err.rstrip()[:1500], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd[:140]}")
        return out

    sftp = ssh.open_sftp()

    print("=== 1. SNAPSHOT ===")
    snap = f"/root/snapshots/asgard-call-attr-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} {' '.join(TAR_FILES)} 2>/dev/null || true", check=False)
    run(f"ls -lh {snap}", check=False)

    print("=== 2. tar + scp ===")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-call-attr-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_FILES:
            tar.add(str(ROOT / rel), arcname=rel.replace("\\", "/"))
    remote_tar = f"/tmp/asgard-call-attr-{STAMP}.tar.gz"
    print(f"local tar: {tar_path} ({tar_path.stat().st_size // 1024} KB)")
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}", timeout=300)

    print("=== 3. MD5 ===")
    for rel in TAR_FILES:
        local_md5 = md5((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            remote_md5 = md5(rf.read())
        ok = local_md5 == remote_md5
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}")
        if not ok:
            raise SystemExit(f"md5 mismatch: {rel}")

    print("=== 4. PROD MARKERS ===")
    for rel, needle, label in MARKERS:
        safe = needle.replace("'", "'\\''")
        out = run(f"grep -Fc '{safe}' {REMOTE}/{rel} || true", check=False).strip()
        try:
            n = int(out.splitlines()[-1]) if out else 0
        except ValueError:
            n = 0
        print(f"  {'OK  ' if n > 0 else 'FAIL'} {label} (вхождений: {n})")
        if n == 0:
            raise SystemExit(f"на проде нет маркера: {label}")

    print("=== 5. RESTART + HEALTH ===")
    run("systemctl restart asgard-crm")
    healthy = False
    for i in range(1, 15):
        time.sleep(2)
        code = run(
            "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
            check=False,
        ).strip()
        print(f"  health try {i}: {code}")
        if code == "200":
            healthy = True
            break
    if not healthy:
        raise SystemExit("health not 200 after restart")
    run("systemctl is-active asgard-crm")

    ver = run(
        f"grep -o \"ASGARD_SHELL_VERSION = '[^']*'\" {REMOTE}/public/index.html | head -1",
        check=False,
    ).strip()
    print(f"prod shell: {ver}")

    sftp.close()
    ssh.close()
    print(f"═══ DONE {VER}. snapshot: {snap} ═══")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
