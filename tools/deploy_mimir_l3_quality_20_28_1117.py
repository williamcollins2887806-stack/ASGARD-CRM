#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1117: L3 quality — read content, archive 7z, OCR search, report-before-write."""
from __future__ import annotations

import hashlib
import io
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
VER = "20.28.1123"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/routes/mimir_chat_api.js",
    "src/services/mimir-chat.js",
    "src/services/mimir-research.js",
    "src/services/mimir-agent-tools.js",
    "src/services/shared-drive-ops.js",
    "src/services/invoice-doc-text.js",
    "tests/shared-drive-search.test.js",
    "public/index.html",
    "public/sw.js",
    "public/h/sw.js",
    "public/h/index.html",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("src/routes/mimir_chat_api.js", "l3_report_first", "L3: отчёт до записи"),
    ("src/routes/mimir_chat_api.js", "l3FinishNudged", "L3: nudge полного отчёта"),
    ("src/services/mimir-research.js", "читай содержимое".replace("читай содержимое", "ЧТЕНИЕ содержимого"), "плейбук: чтение содержимого"),
    ("src/services/mimir-agent-tools.js", "прочитано с диска", "фолбэк чтения с диска"),
    ("src/services/mimir-agent-tools.js", "shared_drive_ocr", "поиск по OCR шары"),
    ("src/services/shared-drive-ops.js", "Найдено по содержимому", "поиск шары по OCR"),
    ("src/services/invoice-doc-text.js", "textFrom7z", "распаковка 7z"),
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
]


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("no key")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def run(ssh, cmd: str, timeout: int = 180):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    return (
        o.channel.recv_exit_status(),
        o.read().decode("utf-8", "replace"),
        e.read().decode("utf-8", "replace"),
    )


def main() -> int:
    for rel in FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard {VER}")
    for t in (
        "tests/mimir-research-level.test.js",
        "tests/mimir-research-nav.test.js",
        "tests/shared-drive-xls.test.js",
        "tests/shared-drive-search.test.js",
    ):
        subprocess.check_call(["node", t], cwd=str(ROOT))
        print(f"  PASS {t}")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-l3-quality-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in FILES)
        code, out, err = run(ssh, f"mkdir -p {snap} && cp -a --parents {remotes} {snap}/ 2>/dev/null; du -sh {snap}")
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in FILES:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-l3-quality-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            "chown www-data:www-data " + " ".join(f"{REMOTE}/{rel}" for rel in FILES) + " 2>/dev/null || true; "
            "echo '  extracted'",
            timeout=300,
        )
        print(out.strip() or err.strip()[:500])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        bad = []
        for rel in FILES:
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(FILES)} files")

        run(ssh, "systemctl restart asgard-crm", timeout=120)
        print("  restarted")

        health = ""
        for _ in range(30):
            time.sleep(2)
            _, health, _ = run(ssh, "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true", timeout=30)
            if health.strip() in ("200", "204"):
                break
        print(f"  health={health.strip()}")
        if health.strip() not in ("200", "204"):
            raise SystemExit("health failed")
        print("=== DEPLOY OK ===")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
