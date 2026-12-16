#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy Command Center TV (Чертог): API + public shell + APK + download page."""
from __future__ import annotations

import hashlib
import io
import subprocess
import sys
import tarfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REMOTE = "/var/www/asgard-crm"
HOST = "root@92.242.61.184"
KEY = Path.home() / ".ssh" / "asgard_crm_deploy"

FILES = [
    "src/index.js",
    "src/routes/command-center-tv.js",
    "src/services/command-center-snapshot.js",
    "src/services/command-center-tv-auth.js",
    "public/command-center-tv-apk.html",
    "public/asgard-command-tv.apk",
]

DIRS = [
    "public/command-center-tv",
]


def ssh(cmd: str, check: bool = True, tries: int = 6, stdin: bytes | None = None, timeout: int = 180) -> str:
    last = ""
    for i in range(1, tries + 1):
        r = subprocess.run(
            [
                "ssh", "-i", str(KEY), "-o", "BatchMode=yes",
                "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=25",
                HOST, cmd,
            ],
            input=stdin,
            capture_output=True,
            timeout=timeout,
        )
        out = (r.stdout or b"").decode("utf-8", "replace").strip()
        err = (r.stderr or b"").decode("utf-8", "replace").strip()
        if r.returncode == 0:
            if out:
                print(out)
            if err:
                print(err, file=sys.stderr)
            return out
        last = err or f"exit {r.returncode}"
        print(f"  ssh {i}/{tries}: {last[:120]}", file=sys.stderr)
        time.sleep(min(40, 8 * i))
    if check:
        raise SystemExit(f"ssh fail: {cmd[:80]} :: {last}")
    return ""


def add_path(tar: tarfile.TarFile, rel: str) -> None:
    p = ROOT / rel
    if not p.exists():
        raise SystemExit(f"missing: {rel}")
    tar.add(p, arcname=rel)


def main() -> int:
    for rel in FILES:
        if not (ROOT / rel).exists():
            raise SystemExit(f"missing file: {rel}")
    for d in DIRS:
        if not (ROOT / d).is_dir():
            raise SystemExit(f"missing dir: {d}")

    # smoke local
    idx = (ROOT / "src/index.js").read_text(encoding="utf-8", errors="replace")
    for needle in ("command-center-tv", "routes/command-center-tv", "commandCenterTvIndexPath"):
        if needle not in idx:
            raise SystemExit(f"index.js missing needle: {needle}")
    shell = (ROOT / "public/command-center-tv/index.html").read_text(encoding="utf-8", errors="replace")
    if "ensureTvAuthThenStart" not in shell:
        raise SystemExit("TV shell missing login gate")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for rel in FILES:
            add_path(tar, rel)
        for d in DIRS:
            add_path(tar, d)
    payload = buf.getvalue()
    print(f"tar {len(payload)} bytes ({len(payload)/1024/1024:.2f} MB)")

    stamp = time.strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-crm-pre-cc-tv-{stamp}"
    ssh(
        f"mkdir -p {snap} && "
        f"cp -a {REMOTE}/src/index.js {snap}/ 2>/dev/null || true; "
        f"cp -a {REMOTE}/src/routes/command-center-tv.js {snap}/ 2>/dev/null || true; "
        f"cp -a {REMOTE}/public/command-center-tv {snap}/ 2>/dev/null || true; "
        f"cp -a {REMOTE}/public/command-center-tv-apk.html {snap}/ 2>/dev/null || true; "
        f"cp -a {REMOTE}/public/asgard-command-tv.apk {snap}/ 2>/dev/null || true; "
        f"echo SNAPSHOT_OK"
    )
    print(f"SNAPSHOT {snap}")

    ssh("set -e; tar -xzf - -C {0}; echo DEPLOYED".format(REMOTE), stdin=payload, timeout=300)

    # md5 checks for key files
    for rel in [
        "src/routes/command-center-tv.js",
        "public/command-center-tv-apk.html",
        "public/asgard-command-tv.apk",
        "public/command-center-tv/index.html",
        "public/command-center-tv/pair.html",
    ]:
        local = hashlib.md5((ROOT / rel).read_bytes()).hexdigest()
        remote = ssh(f"md5sum {REMOTE}/{rel} | awk '{{print $1}}'").strip()
        ok = "OK" if remote == local else "FAIL"
        print(f"MD5 {ok} {rel}")
        if remote != local:
            raise SystemExit(f"MD5 mismatch: {rel}")

    print("=== RESTART asgard-crm ===")
    ssh("systemctl restart asgard-crm && sleep 8 && systemctl is-active asgard-crm", timeout=240)

    print("=== HTTP checks ===")
    ssh("curl -sI https://asgard-crm.ru/command-center-tv-apk.html | head -8")
    ssh("curl -sI https://asgard-crm.ru/asgard-command-tv.apk | head -8")
    ssh("curl -sI https://asgard-crm.ru/command-center-tv/ | head -8")
    # pair start should be 200 JSON without auth
    ssh(
        "curl -sS -X POST https://asgard-crm.ru/api/command-center/tv-pair/start "
        "-H 'Content-Type: application/json' | head -c 400; echo"
    )
    # snapshot without token → 401
    ssh("curl -sS -o /dev/null -w '%{http_code}\\n' https://asgard-crm.ru/api/command-center/tv-snapshot")

    print("=== DONE command-center-tv ===")
    print("DOWNLOAD https://asgard-crm.ru/command-center-tv-apk.html")
    print("APK      https://asgard-crm.ru/asgard-command-tv.apk")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
