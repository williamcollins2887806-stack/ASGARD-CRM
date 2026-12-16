#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Scoped deploy 20.28.512: Моё оборудование (employee holders + история),
fix showModal с маркета, holder_user_id в карточке.

Deploy-gate HEAD!=.last-verified из-за чужой дельты (V483/V486 и др.) —
по явной команде «выкатывай» льём ТОЛЬКО этот пакет.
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

VER = "20.28.512"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
SSH_HOST = "root@92.242.61.184"
PROJECT = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
SNAP = f"/root/snapshots/asgard-crm-pre-deploy-myeq-{STAMP}.tgz"

FILES = [
    "src/routes/equipment.js",
    "public/assets/js/my_equipment.js",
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
    for attempt in range(1, 8):
        p = run(
            [
                "ssh", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
                "-o", "ConnectTimeout=45", "-o", "ServerAliveInterval=10",
                "-o", "ServerAliveCountMax=6", SSH_HOST, remote,
            ],
            check=False,
        )
        if p.returncode == 0:
            return p
        print(f"  [ssh] попытка {attempt}/7 rc={p.returncode}", flush=True)
        time.sleep(5)
    raise SystemExit(f"SSH fail: {remote[:160]}")


def scp_retry(local: str, remote: str) -> None:
    for attempt in range(1, 8):
        p = run(
            [
                "scp", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
                "-o", "ConnectTimeout=45", local, f"{SSH_HOST}:{remote}",
            ],
            check=False,
        )
        if p.returncode == 0:
            return
        print(f"  [scp] попытка {attempt}/7 rc={p.returncode}", flush=True)
        time.sleep(5)
    raise SystemExit(f"scp fail: {remote}")


def main() -> None:
    print(f"DEPLOY my-equipment / holders / showModal — shell {VER}", flush=True)
    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=False)

    eq = (ROOT / "src/routes/equipment.js").read_text(encoding="utf-8")
    if "OR emp.user_id = $1" not in eq:
        raise SystemExit("equipment.js: нет фильтра by-holder по employee.user_id")
    if "/my/movements" not in eq:
        raise SystemExit("equipment.js: нет /my/movements")
    if "holder_user_id" not in eq:
        raise SystemExit("equipment.js: нет holder_user_id")

    my = (ROOT / "public/assets/js/my_equipment.js").read_text(encoding="utf-8")
    if "my/movements" not in my:
        raise SystemExit("my_equipment.js: нет блока истории")

    wh = (ROOT / "public/assets/js/warehouse-v2-equipment.js").read_text(encoding="utf-8")
    if "ensureDeps()" not in wh or "AsgardUI.showModal" not in wh:
        raise SystemExit("warehouse-v2-equipment.js: нет ensureDeps/AsgardUI fallback")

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
        remote_tar = f"/tmp/asgard-myeq-{STAMP}.tgz"
        print(f"scp pack ({tar_path.stat().st_size} bytes) -> {remote_tar}", flush=True)
        scp_retry(str(tar_path), remote_tar)
        ssh(
            f"tar -C {PROJECT} -xzf {remote_tar} && "
            f"cd {PROJECT} && "
            f"grep -n \"SHELL_VERSION = '{VER}'\" public/sw.js | head -1 && "
            f"grep -c \"ASGARD_SHELL_VERSION = '{VER}'\" public/index.html && "
            f"grep -c 'OR emp.user_id' src/routes/equipment.js && "
            f"grep -c 'my/movements' public/assets/js/my_equipment.js && "
            f"systemctl restart asgard-crm && sleep 2 && "
            f"systemctl is-active asgard-crm"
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
        "export PGPASSWORD=123456789; "
        "psql -U asgard -d asgard_crm -tAc "
        "\"SELECT COUNT(*) FROM equipment e "
        "LEFT JOIN employees emp ON emp.id=e.current_holder_employee_id "
        "WHERE e.deleted_at IS NULL AND e.status!='written_off' "
        "AND (e.current_holder_id=3474 OR emp.user_id=3474);\""
    )
    print(f"smoke by-holder-3474 count: {smoke.stdout.strip()}", flush=True)
    print(f"DONE deploy myeq {VER} snap={SNAP}", flush=True)


if __name__ == "__main__":
    main()
