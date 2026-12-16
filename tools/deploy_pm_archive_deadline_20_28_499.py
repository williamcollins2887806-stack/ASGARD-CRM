#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Fix: архив РП брал asOf из rev.updated_at (бампы после финала) → ложная просрочка.
Теперь closed_at из лога finalize. Shell 20.28.499 + restart бэкенда.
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
sys.path.insert(0, str(ROOT / "tools"))
import shell_guard  # noqa: E402

VER = "20.28.499"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
SSH_HOST = "root@92.242.61.184"
PROJECT = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
SNAP = f"/root/snapshots/asgard-crm-pre-deploy-pm-archive-dl-{STAMP}.tgz"

FILES = [
    "src/routes/pm-duty.js",
    "public/assets/js/pm_duty.js",
    "public/assets/js/rp_calc_modal.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
]

MARKERS = [
    ("src/routes/pm-duty.js", "AS closed_at"),
    ("src/routes/pm-duty.js", "action = 'finalize'"),
    ("public/assets/js/pm_duty.js", "row.closed_at || row.analysis_finalized_at"),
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
    print(f"$ {' '.join(cmd[:8])}{' ...' if len(cmd) > 8 else ''}", flush=True)
    p = subprocess.run(
        cmd, capture_output=True, text=True, encoding="utf-8", errors="replace"
    )
    if p.stdout.strip():
        print(p.stdout[-8000:], flush=True)
    if p.stderr.strip():
        print("STDERR:", p.stderr[-2000:], flush=True)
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
        print(f"  [ssh] попытка {attempt}/4 rc={p.returncode}", flush=True)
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
        print(f"  [scp] попытка {attempt}/4 rc={p.returncode}", flush=True)
        time.sleep(4)
    raise SystemExit(f"scp fail: {remote}")


def main() -> None:
    print(f"DEPLOY pm-archive closed_at — shell {VER}", flush=True)
    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=False)
    for rel in FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"нет файла: {rel}")
    for rel, needle in MARKERS:
        if needle not in (ROOT / rel).read_text(encoding="utf-8"):
            raise SystemExit(f"маркер отсутствует: {rel} :: {needle}")
    print("preflight OK", flush=True)

    listed = " ".join(FILES)
    ssh(f"mkdir -p /root/snapshots && tar -C {PROJECT} -czf {SNAP} {listed} 2>/dev/null; ls -lh {SNAP}")

    with tempfile.TemporaryDirectory() as tmp:
        tar_path = Path(tmp) / "pack.tgz"
        with tarfile.open(tar_path, "w:gz") as tar:
            for rel in FILES:
                tar.add(ROOT / rel, arcname=rel)
        remote_tar = f"/tmp/asgard-pm-archive-dl-{STAMP}.tgz"
        scp_retry(str(tar_path), remote_tar)
        ssh(f"cd {PROJECT} && tar xzf {remote_tar} && rm -f {remote_tar} && echo EXTRACT_OK")

    for rel in FILES:
        local = md5_file(ROOT / rel)
        remote = (ssh(f"md5sum {PROJECT}/{rel}").stdout or "").split()[0]
        print(f"  {'OK' if remote == local else 'FAIL'} {rel}", flush=True)
        if remote != local:
            raise SystemExit(f"md5 mismatch: {rel}")

    ssh("systemctl restart asgard-crm && sleep 4 && systemctl is-active asgard-crm")
    ssh(
        f"grep -oP \"SHELL_VERSION = '\\K[^']+\" {PROJECT}/public/sw.js; "
        f"grep -c \"AS closed_at\" {PROJECT}/src/routes/pm-duty.js; "
        f"curl -s -o /dev/null -w 'home:%{{http_code}}\\n' https://asgard-crm.ru/"
    )
    print(f"DONE shell {VER}; snap {SNAP}", flush=True)


if __name__ == "__main__":
    main()
