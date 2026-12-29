#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1129: D-579 — пуши LogMonitor по уровням + draft work-link.

ВАЖНО: файлы берём из git HEAD (git show HEAD:<rel>), а не из рабочего дерева —
в рабочем дереве есть чужие незакоммиченные правки (DIR_ROLES в payment-invoices.js,
print-*, voice-realtime), которые на прод не едут.
"""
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
VER = "20.28.1129"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/services/log-monitor-cron.js",
    "src/services/notify.js",
    "src/routes/admin-system.js",
    "src/routes/payment-invoices.js",
    "public/assets/js/system-panel.js",
    "public/assets/js/procurement-page.js",
    "public/sw.js",
    "public/index.html",
    "public/h/sw.js",
    "public/h/index.html",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/game/oil-asgard/index.html",
    "public/m/game/oil-asgard/index.html",
]

MARKERS = [
    ("src/services/log-monitor-cron.js", "classifySeverity", "классификатор 3 уровней"),
    ("src/services/log-monitor-cron.js", "getSummary", "сводка для панели"),
    ("src/services/log-monitor-cron.js", "NORMAL_INFO_RE", "normal-info (MimirLive/FolderSorter)"),
    ("src/services/notify.js", "isMediumPriority", "priority в notify"),
    ("src/routes/admin-system.js", "/log-summary", "эндпоинт сводки"),
    ("src/routes/payment-invoices.js", "pay.status !== 'awaiting_dir' && pay.status !== 'draft'", "draft work-link"),
    ("public/assets/js/procurement-page.js", "pay.status !== 'awaiting_dir' && pay.status !== 'draft'", "canEditWork draft"),
    ("public/assets/js/system-panel.js", "loadLogSummary", "карточка сводки в панели"),
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
]

FORBIDDEN_IN_HEAD = [
    ("src/routes/payment-invoices.js", "director-roles", "чужой импорт DIR_ROLES не должен ехать"),
    ("src/index.js", "voice-realtime", "чужая правка voice-realtime не должна ехать"),
]


def git_show(rel: str) -> bytes:
    return subprocess.check_output(["git", "show", f"HEAD:{rel}"], cwd=str(ROOT))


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
    blobs = {}
    for rel in FILES:
        blob = git_show(rel)
        if not blob:
            raise SystemExit(f"empty in HEAD: {rel}")
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        text = blobs[rel].decode("utf-8")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")
    for rel, needle, label in FORBIDDEN_IN_HEAD:
        if rel in blobs and needle in blobs[rel].decode("utf-8"):
            raise SystemExit(f"в HEAD запрещённое: {label} ({rel})")

    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    # shell_guard проверяет рабочее дерево/HEAD; deploy-gate: HEAD == .last-verified
    # либо дельта только не-деплойная (последний коммит — tests/reports).
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)
    print(f"  PASS shell_guard {VER} deploy_gate")

    for t in (
        "tests/log-monitor-severity.test.js",
        "tests/log-monitor-sight.test.js",
    ):
        subprocess.check_call(["node", t], cwd=str(ROOT))
        print(f"  PASS {t}")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-d579-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in FILES)
        code, out, err = run(ssh, f"mkdir -p {snap} && cp -a --parents {remotes} {snap}/ 2>/dev/null; du -sh {snap}")
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in FILES:
                    blob = blobs[rel]
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-d579-{STAMP}.tar.gz"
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
            local = md5(blobs[rel])
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(FILES)} files (из HEAD)")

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
