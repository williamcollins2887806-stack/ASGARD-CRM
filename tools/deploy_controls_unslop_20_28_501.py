#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Controls + residual unslop → shell 20.28.501.
Канон switch/checkbox/chrome, снятие декоративных infinite pulse/glow.
Не трогает Huginn / v2. Backend MLSP/doc-hub WIP не входит.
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

VER = "20.28.501"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
SSH_HOST = "root@92.242.61.184"
PROJECT = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
SNAP = f"/root/snapshots/asgard-crm-pre-deploy-controls-{STAMP}.tgz"
BASE = "68b29b52"  # director commit; наш пакет — поверх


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
    raise SystemExit(f"SSH fail: {remote[:120]}")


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


def collect_files() -> list[str]:
    p = run(
        ["git", "diff", "--name-only", f"{BASE}..HEAD", "--",
         "public/assets", "public/m", "public/index.html", "public/sw.js",
         "public/h", "public/ting", "public/ting-tv", "public/download.html"],
    )
    files = []
    for line in p.stdout.splitlines():
        rel = line.strip().replace("\\", "/")
        if not rel:
            continue
        path = ROOT / rel
        if path.is_file():
            files.append(rel)
        elif path.is_dir():
            for child in path.rglob("*"):
                if child.is_file():
                    files.append(child.relative_to(ROOT).as_posix())
    # always ensure controls css
    must = [
        "public/assets/css/asgard-controls.css",
        "public/index.html",
        "public/sw.js",
        "public/h/index.html",
        "public/h/sw.js",
        "public/m/index.html",
    ]
    for m in must:
        if m not in files and (ROOT / m).is_file():
            files.append(m)
    # unique
    seen = set()
    out = []
    for f in files:
        if f not in seen:
            seen.add(f)
            out.append(f)
    return out


def main() -> None:
    print(f"DEPLOY controls+unslop — shell {VER}", flush=True)
    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=True)

    files = collect_files()
    print(f"files: {len(files)}", flush=True)
    for rel in ("public/assets/css/asgard-controls.css", "public/index.html", "public/sw.js"):
        if rel not in files:
            raise SystemExit(f"нет в списке: {rel}")
        text = (ROOT / rel).read_text(encoding="utf-8")
        if VER not in text and rel.endswith((".html", ".js")):
            raise SystemExit(f"версия {VER} не найдена в {rel}")
    css = (ROOT / "public/assets/css/asgard-controls.css").read_text(encoding="utf-8")
    if "asg-switch" not in css and ".asg-switch" not in css:
        # tolerate alternate class names
        if "elastic" not in css and "--asg-sw" not in css:
            raise SystemExit("asgard-controls.css: нет маркеров switch")
    idx = (ROOT / "public/index.html").read_text(encoding="utf-8")
    if "asgard-controls.css" not in idx:
        raise SystemExit("index.html не ссылается на asgard-controls.css")
    print("preflight OK", flush=True)

    # snapshot: shell + controls + sample of m
    snap_list = " ".join(
        [
            "public/index.html",
            "public/sw.js",
            "public/assets/css/asgard-controls.css",
            "public/assets/css/cr-checkbox.css",
            "public/assets/css/app.css",
            "public/assets/js/mango.js",
            "public/m/index.html",
        ]
    )
    ssh(f"mkdir -p /root/snapshots && tar -C {PROJECT} -czf {SNAP} {snap_list} 2>/dev/null; ls -lh {SNAP}")

    with tempfile.TemporaryDirectory() as tmp:
        tar_path = Path(tmp) / "pack.tgz"
        with tarfile.open(tar_path, "w:gz") as tf:
            for rel in files:
                tf.add(ROOT / rel, arcname=rel)
        remote_tar = f"/tmp/asgard-controls-{STAMP}.tgz"
        print(f"scp pack ({tar_path.stat().st_size} bytes) → {remote_tar}", flush=True)
        scp_retry(str(tar_path), remote_tar)
        ssh(
            f"tar -C {PROJECT} -xzf {remote_tar} && "
            f"cd {PROJECT} && "
            f"grep -n \"SHELL_VERSION = '{VER}'\" public/sw.js | head -1 && "
            f"grep -c asgard-controls.css public/index.html && "
            f"test -f public/assets/css/asgard-controls.css && "
            f"grep -c \"ASGARD_SHELL_VERSION = '{VER}'\" public/index.html && "
            f"grep -o 'index-[A-Za-z0-9_-]*\\.js' public/m/index.html | head -1 && "
            f"systemctl restart asgard-crm && sleep 3 && "
            f"systemctl is-active asgard-crm && "
            f"for i in 1 2 3 4 5 6; do "
            f"  code=$(curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:3000/api/health || true); "
            f"  echo try_$i:$code; "
            f"  [ \"$code\" = \"200\" ] && break; "
            f"  sleep 2; "
            f"done"
        )

    print("POST-CHECK md5:", flush=True)
    check = [
        "public/index.html",
        "public/sw.js",
        "public/assets/css/asgard-controls.css",
        "public/assets/css/cr-checkbox.css",
        "public/assets/js/mango.js",
        "public/m/index.html",
    ]
    local_md5 = {rel: md5_file(ROOT / rel) for rel in check}
    remote = ssh("cd /var/www/asgard-crm && md5sum " + " ".join(check))
    for line in remote.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 2:
            md, path = parts[0], parts[1]
            # path may be relative
            rel = path if not path.startswith("/") else path
            for k, v in local_md5.items():
                if rel.endswith(k) or rel == k:
                    ok = md == v
                    print(f"  {'OK' if ok else 'FAIL'} {k} local={v} prod={md}", flush=True)
                    if not ok:
                        raise SystemExit(f"md5 mismatch: {k}")

    # HTTP smoke
    smoke = ssh(
        "curl -s -o /dev/null -w '%{http_code}' https://asgard-crm.ru/assets/css/asgard-controls.css "
        "|| curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/assets/css/asgard-controls.css"
    )
    print(f"asgard-controls.css HTTP: {smoke.stdout.strip()}", flush=True)

    print(f"DONE deploy controls+unslop {VER} snap={SNAP}", flush=True)


if __name__ == "__main__":
    main()
