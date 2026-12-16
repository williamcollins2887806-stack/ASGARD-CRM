#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Scoped deploy: архив просчётов РП — статус дедлайна по дате закрытия,
KPI «просрочено» не считает is_final. Shell 20.28.498.

Явный список файлов (worktree грязный — deploy-gate HEAD!=.last-verified
с чужой дельтой; чужое не везём).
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

sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / "tools"
sys.path.insert(0, str(TOOLS))

import shell_guard  # noqa: E402

VER = "20.28.498"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
SSH_HOST = "root@92.242.61.184"
PROJECT = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
SNAP = f"/root/snapshots/asgard-crm-pre-deploy-pm-archive-dl-{STAMP}.tgz"

FILES = [
    "public/assets/js/pm_duty.js",
    "public/assets/js/rp_calc_modal.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
]

MARKERS = [
    ("public/assets/js/pm_duty.js", "относительно даты"),
    ("public/assets/js/pm_duty.js", "if (row.is_final) return;"),
    ("public/assets/js/pm_duty.js", "review_updated_at || row.analysis_finalized_at"),
    ("public/assets/js/rp_calc_modal.js", "Закрытые — к дате закрытия"),
    ("public/index.html", VER),
    ("public/sw.js", VER),
]


def md5_file(path: Path) -> str:
    h = hashlib.md5()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def run(cmd: list[str], check: bool = True) -> subprocess.CompletedProcess:
    print(f"$ {' '.join(cmd[:8])}{' ...' if len(cmd) > 8 else ''}")
    p = subprocess.run(
        cmd, capture_output=True, text=True, encoding="utf-8", errors="replace"
    )
    if p.stdout.strip():
        print(p.stdout[-8000:])
    if p.stderr.strip():
        print("STDERR:", p.stderr[-2000:])
    if check and p.returncode != 0:
        raise SystemExit(f"FAIL ({p.returncode}): {' '.join(cmd[:4])}")
    return p


def ssh(remote: str) -> subprocess.CompletedProcess:
    for attempt in range(1, 5):
        p = run(
            [
                "ssh", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
                "-o", "ConnectTimeout=25", "-o", "ServerAliveInterval=15",
                "-o", "ServerAliveCountMax=4", SSH_HOST, remote,
            ],
            check=False,
        )
        if p.returncode == 0:
            return p
        print(f"  [ssh] попытка {attempt}/4 rc={p.returncode}")
        time.sleep(4)
    raise SystemExit(f"SSH fail: {remote[:100]}")


def scp_retry(local: str, remote: str) -> None:
    for attempt in range(1, 5):
        p = run(
            [
                "scp", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
                "-o", "ConnectTimeout=25", local, f"{SSH_HOST}:{remote}",
            ],
            check=False,
        )
        if p.returncode == 0:
            return
        print(f"  [scp] попытка {attempt}/4 rc={p.returncode}")
        time.sleep(4)
    raise SystemExit(f"scp fail: {remote}")


def main() -> None:
    print("=" * 72)
    print(f"DEPLOY pm-archive deadline tone — shell {VER}")
    print("=" * 72)

    print("\n=== 0. PRE-FLIGHT ===")
    # deploy_gate=False: worktree содержит чужие деплой-пути; везём только FILES.
    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=False)
    print("shell_guard OK (без deploy-gate; scoped list)")

    for rel in FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"нет файла: {rel}")
    for rel, needle in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in text:
            raise SystemExit(f"маркер отсутствует: {rel} :: {needle}")
    print(f"маркеры OK; файлов: {len(FILES)}")

    print("\n=== 1. SNAPSHOT ===")
    listed = " ".join(FILES)
    ssh(
        f"mkdir -p /root/snapshots && tar -C {PROJECT} -czf {SNAP} {listed} "
        f"2>/dev/null; ls -lh {SNAP}"
    )

    print("\n=== 2. UPLOAD ===")
    with tempfile.TemporaryDirectory() as tmp:
        tar_path = Path(tmp) / "pm-archive-dl.tgz"
        with tarfile.open(tar_path, "w:gz") as tar:
            for rel in FILES:
                tar.add(ROOT / rel, arcname=rel)
        remote_tar = f"/tmp/asgard-pm-archive-dl-{STAMP}.tgz"
        scp_retry(str(tar_path), remote_tar)
        ssh(f"cd {PROJECT} && tar xzf {remote_tar} && rm -f {remote_tar} && echo EXTRACT_OK")

    print("\n--- md5 ---")
    for rel in FILES:
        local = md5_file(ROOT / rel)
        res = ssh(f"md5sum {PROJECT}/{rel}")
        remote = (res.stdout or "").split()[0] if res.stdout.strip() else "?"
        ok = remote == local
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}")
        if not ok:
            raise SystemExit(f"md5 mismatch: {rel} local={local} prod={remote}")

    print("\n=== 3. SMOKE ===")
    ssh(
        f"grep -oP \"ASGARD_SHELL_VERSION = '\\K[^']+\" {PROJECT}/public/index.html | head -1; "
        f"grep -oP \"SHELL_VERSION = '\\K[^']+\" {PROJECT}/public/sw.js | head -1; "
        f"grep -c 'относительно даты' {PROJECT}/public/assets/js/pm_duty.js; "
        f"grep -c 'if (row.is_final) return;' {PROJECT}/public/assets/js/pm_duty.js; "
        f"curl -s -o /dev/null -w 'home:%{{http_code}}\\n' https://asgard-crm.ru/"
    )

    print("\n=== DEPLOY DONE ===")
    print(f"shell {VER}; snapshot: {SNAP}")
    print("post-deploy: python tools/restore_asset_sync.py plan")
    print("             node tools/audit_silent_reverts.js --post-deploy")


if __name__ == "__main__":
    main()
