#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Hotfix: битый cubic-bezier в app.css (unslop a8d7099d) ронял парсинг
~95% правил → «нет стилей» на просчётах/кассе/календаре/ДР.
Плюс SW больше не подменяет .css/.js на offline.html.
Shell 20.28.508.

Deploy-gate HEAD!=.last-verified из-за чужой дельты (V483 и др.) —
по явной команде «катить» выкатываем ТОЛЬКО этот scoped-пакет.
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

VER = "20.28.508"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
SSH_HOST = "root@92.242.61.184"
PROJECT = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
SNAP = f"/root/snapshots/asgard-crm-pre-deploy-appcss-{STAMP}.tgz"

FILES = [
    "public/assets/css/app.css",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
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
        print(p.stdout[-6000:], flush=True)
    if p.stderr.strip():
        print("STDERR:", p.stderr[-2000:], flush=True)
    if check and p.returncode != 0:
        raise SystemExit(f"FAIL ({p.returncode}): {' '.join(cmd[:4])}")
    return p


def ssh(remote: str) -> subprocess.CompletedProcess:
    for attempt in range(1, 6):
        p = run(
            [
                "ssh", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
                "-o", "ConnectTimeout=30", "-o", "ServerAliveInterval=15",
                "-o", "ServerAliveCountMax=4", SSH_HOST, remote,
            ],
            check=False,
        )
        if p.returncode == 0:
            return p
        print(f"  [ssh] попытка {attempt}/5 rc={p.returncode}", flush=True)
        time.sleep(4)
    raise SystemExit(f"SSH fail: {remote[:160]}")


def scp_retry(local: str, remote: str) -> None:
    for attempt in range(1, 6):
        p = run(
            [
                "scp", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
                "-o", "ConnectTimeout=30", local, f"{SSH_HOST}:{remote}",
            ],
            check=False,
        )
        if p.returncode == 0:
            return
        print(f"  [scp] попытка {attempt}/5 rc={p.returncode}", flush=True)
        time.sleep(4)
    raise SystemExit(f"scp fail: {remote}")


def main() -> None:
    print(f"DEPLOY app.css cubic-bezier fix — shell {VER}", flush=True)
    # UTF-8 / version / tags — без deploy-gate (чужая дельта в HEAD)
    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=False)

    app = (ROOT / "public/assets/css/app.css").read_text(encoding="utf-8")
    if "cubic-bezier(0.5, 0, 0.5;" in app:
        raise SystemExit("app.css всё ещё содержит битый cubic-bezier")
    if app.count("cubic-bezier(0.5, 0, 0.5, 1)") < 3:
        raise SystemExit("app.css: нет 3 исправленных cubic-bezier")
    sw = (ROOT / "public/sw.js").read_text(encoding="utf-8")
    if "НЕ перехватывать SW" not in sw:
        raise SystemExit("sw.js: нет маркера bypass CSS/JS")
    idx = (ROOT / "public/index.html").read_text(encoding="utf-8")
    if f"ASGARD_SHELL_VERSION = '{VER}'" not in idx:
        raise SystemExit(f"index.html: нет версии {VER}")
    print("preflight OK", flush=True)

    snap_list = " ".join(FILES)
    ssh(
        f"mkdir -p /root/snapshots && tar -C {PROJECT} -czf {SNAP} {snap_list} "
        f"&& ls -lh {SNAP}"
    )

    with tempfile.TemporaryDirectory() as tmp:
        tar_path = Path(tmp) / "pack.tgz"
        with tarfile.open(tar_path, "w:gz") as tf:
            for rel in FILES:
                tf.add(ROOT / rel, arcname=rel)
        remote_tar = f"/tmp/asgard-appcss-{STAMP}.tgz"
        print(f"scp pack ({tar_path.stat().st_size} bytes) → {remote_tar}", flush=True)
        scp_retry(str(tar_path), remote_tar)
        # static-only: nginx root — рестарт node не нужен
        ssh(
            f"tar -C {PROJECT} -xzf {remote_tar} && "
            f"cd {PROJECT} && "
            f"grep -n \"SHELL_VERSION = '{VER}'\" public/sw.js | head -1 && "
            f"grep -c \"ASGARD_SHELL_VERSION = '{VER}'\" public/index.html && "
            f"! grep -F 'cubic-bezier(0.5, 0, 0.5;' public/assets/css/app.css && "
            f"grep -c 'cubic-bezier(0.5, 0, 0.5, 1)' public/assets/css/app.css && "
            f"grep -c 'НЕ перехватывать SW' public/sw.js"
        )

    print("POST-CHECK md5:", flush=True)
    local_md5 = {rel: md5_file(ROOT / rel) for rel in FILES}
    remote = ssh("cd /var/www/asgard-crm && md5sum " + " ".join(FILES))
    for line in remote.stdout.splitlines():
        parts = line.split()
        if len(parts) < 2:
            continue
        md, path = parts[0], parts[1]
        for k, v in local_md5.items():
            if path.endswith(k) or path == k:
                ok = md == v
                print(f"  {'OK' if ok else 'FAIL'} {k}", flush=True)
                if not ok:
                    raise SystemExit(f"md5 mismatch: {k} local={v} prod={md}")

    smoke = ssh(
        "curl -sS -m 10 -o /tmp/app.css.smoke -w '%{http_code} %{size_download}' "
        "-H 'Host: asgard-crm.ru' -k https://127.0.0.1/assets/css/app.css && "
        "! grep -F 'cubic-bezier(0.5, 0, 0.5;' /tmp/app.css.smoke && "
        "echo OK_SMOKE"
    )
    print(f"smoke: {smoke.stdout.strip()}", flush=True)
    print(f"DONE deploy appcss {VER} snap={SNAP}", flush=True)


if __name__ == "__main__":
    main()
