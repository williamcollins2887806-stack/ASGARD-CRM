#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Scoped deploy 20.28.537:
 1) карточка оборудования с маркета больше не без стилей (injectCSS в ensureDeps);
 2) выравнивание рассогласованной оболочки на проде (index 536 / sw 535 / h 535 -> 537).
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

VER = "20.28.537"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
SSH_HOST = "root@92.242.61.184"
PROJECT = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
SNAP = f"/root/snapshots/asgard-crm-pre-deploy-eqcard-{STAMP}.tgz"

FILES = [
    "public/assets/js/warehouse-v2-equipment.js",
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
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.stdout.strip():
        print(p.stdout[-8000:], flush=True)
    if p.stderr.strip():
        print("STDERR:", p.stderr[-2000:], flush=True)
    if check and p.returncode != 0:
        raise SystemExit(f"FAIL ({p.returncode}): {' '.join(cmd[:4])}")
    return p


def ssh(remote: str) -> subprocess.CompletedProcess:
    for attempt in range(1, 8):
        p = run([
            "ssh", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
            "-o", "ConnectTimeout=45", "-o", "ServerAliveInterval=10",
            "-o", "ServerAliveCountMax=6", SSH_HOST, remote,
        ], check=False)
        if p.returncode == 0:
            return p
        print(f"  [ssh] попытка {attempt}/7 rc={p.returncode}", flush=True)
        time.sleep(5)
    raise SystemExit(f"SSH fail: {remote[:160]}")


def scp_retry(local: str, remote: str) -> None:
    for attempt in range(1, 8):
        p = run([
            "scp", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
            "-o", "ConnectTimeout=45", local, f"{SSH_HOST}:{remote}",
        ], check=False)
        if p.returncode == 0:
            return
        print(f"  [scp] попытка {attempt}/7 rc={p.returncode}", flush=True)
        time.sleep(5)
    raise SystemExit(f"scp fail: {remote}")


def main() -> None:
    print(f"DEPLOY equipment card styles + shell sync — {VER}", flush=True)
    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=False)

    wh = (ROOT / "public/assets/js/warehouse-v2-equipment.js").read_text(encoding="utf-8")
    dep = wh[wh.index("function ensureDeps"): wh.index("function ensureDeps") + 1500]
    if "injectCSS();" not in dep:
        raise SystemExit("warehouse-v2-equipment.js: ensureDeps без injectCSS()")
    if "AsgardUI.showModal" not in wh:
        raise SystemExit("warehouse-v2-equipment.js: нет fallback AsgardUI.showModal")

    for rel, pat in [
        ("public/sw.js", f"SHELL_VERSION = '{VER}'"),
        ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'"),
        ("public/h/sw.js", f"SHELL_VERSION = '{VER}'"),
        ("public/h/index.html", f"VER = '{VER}'"),
    ]:
        if pat not in (ROOT / rel).read_text(encoding="utf-8"):
            raise SystemExit(f"{rel}: нет {pat}")
    print("preflight OK", flush=True)

    snap_list = " ".join(FILES)
    ssh(f"mkdir -p /root/snapshots && tar -C {PROJECT} -czf {SNAP} {snap_list} && ls -lh {SNAP}")

    with tempfile.TemporaryDirectory() as tmp:
        tar_path = Path(tmp) / "pack.tgz"
        with tarfile.open(tar_path, "w:gz") as tf:
            for rel in FILES:
                tf.add(ROOT / rel, arcname=rel)
        remote_tar = f"/tmp/asgard-eqcard-{STAMP}.tgz"
        print(f"scp pack ({tar_path.stat().st_size} bytes) -> {remote_tar}", flush=True)
        scp_retry(str(tar_path), remote_tar)
        ssh(
            f"tar -C {PROJECT} -xzf {remote_tar} && cd {PROJECT} && "
            f"grep -c 'injectCSS();' public/assets/js/warehouse-v2-equipment.js && "
            f"grep -n \"SHELL_VERSION = '{VER}'\" public/sw.js | head -1 && "
            f"grep -c \"ASGARD_SHELL_VERSION = '{VER}'\" public/index.html && "
            f"grep -c \"VER = '{VER}'\" public/h/index.html && "
            f"systemctl restart asgard-crm && sleep 3 && systemctl is-active asgard-crm"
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
        f"cd {PROJECT} && "
        f"grep -o 'warehouse-v2-equipment.js?v=[0-9.]*' public/index.html && "
        f"curl -sS -m 20 -o /tmp/wh2eq.js -w 'http:%{{http_code}} bytes:%{{size_download}}\\n' "
        f"-H 'Host: asgard-crm.ru' -k 'https://127.0.0.1/assets/js/warehouse-v2-equipment.js?v={VER}' && "
        f"grep -c 'injectCSS();' /tmp/wh2eq.js"
    )
    print(f"smoke:\n{smoke.stdout.strip()}", flush=True)
    print(f"DONE deploy eqcard {VER} snap={SNAP}", flush=True)


if __name__ == "__main__":
    main()
