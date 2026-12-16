#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: автовыбор гарнитуры + AudioContext.setSinkId (20.28.803).

1) Микрофон: джек «Микрофон (Realtek)», иначе штатный Array.
2) Входящий звук звонка шёл в audioCtx.destination (системный Default),
   setSinkId на <audio> не работал — теперь audioCtx.setSinkId(prefs.output).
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
VER = "20.28.803"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

TAR_FILES = [
    "public/assets/js/phone_core.js",
    "public/assets/js/audio-devices.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/assets/js/phone_core.js", "applyRemoteSink", "AudioContext sink"),
    ("public/assets/js/phone_core.js", "isHeadsetMicDevice", "headset prefer"),
    ("public/assets/js/phone_core.js", "ensurePreferredAudioPrefs", "auto prefs"),
    ("public/assets/js/audio-devices.js", "Автовыбор", "UI auto hint"),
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
            raise SystemExit(f"no marker: {label}")
        print(f"  OK {label}")

    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    (ROOT / "tests" / "reports" / ".last-verified").write_text(head + "\n", encoding="utf-8")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 8):
        try:
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45, banner_timeout=90, auth_timeout=90)
            print(f"ssh ok ({attempt})")
            break
        except Exception as e:
            print(f"ssh fail {attempt}: {e}")
            if attempt == 7:
                raise SystemExit("ssh failed")
            time.sleep(5)

    def run(cmd, check=True, timeout=600):
        print(f"$ {cmd[:220]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:3000])
        if err.strip():
            print(err.rstrip()[:1000], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"exit {code}: {cmd[:120]}")
        return out

    sftp = ssh.open_sftp()
    snap = f"/root/snapshots/asgard-headset-sink-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} {' '.join(TAR_FILES)} 2>/dev/null || true", check=False)

    tar_path = Path(tempfile.gettempdir()) / f"asgard-headset-sink-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_FILES:
            tar.add(str(ROOT / rel), arcname=rel.replace("\\", "/"))
    remote_tar = f"/tmp/asgard-headset-sink-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")

    for rel in TAR_FILES:
        local_md5 = md5((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            remote_md5 = md5(rf.read())
        print(f"  {'OK' if local_md5 == remote_md5 else 'FAIL'} {rel}")
        if local_md5 != remote_md5:
            raise SystemExit(f"md5 {rel}")

    for rel, needle, label in MARKERS:
        safe = needle.replace("'", "'\\''")
        out = run(f"grep -Fc '{safe}' {REMOTE}/{rel} || true", check=False).strip()
        n = int(out.splitlines()[-1]) if out and out.splitlines()[-1].isdigit() else 0
        print(f"  {'OK' if n else 'FAIL'} {label} ({n})")
        if n == 0:
            raise SystemExit(f"marker missing: {label}")

    # Только статика — рестарт не обязателен, но сбросит кэш node static если есть
    run("systemctl restart asgard-crm")
    for i in range(1, 12):
        time.sleep(2)
        code = run("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true", check=False).strip()
        print(f"  health {i}: {code}")
        if code == "200":
            break
    else:
        raise SystemExit("health fail")

    sftp.close()
    ssh.close()
    print(f"═══ DONE {VER} snap={snap} ═══")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
