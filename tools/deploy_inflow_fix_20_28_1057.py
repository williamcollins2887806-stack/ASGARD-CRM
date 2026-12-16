#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Scoped deploy: inflow schedule pile-up fix + year fullscreen (20.28.1057)."""
from __future__ import annotations

import os
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOST = "92.242.61.184"
REMOTE = "/var/www/asgard-crm"
KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
VERSION = "20.28.1057"

CORE = [
    "src/services/inflow-schedule.js",
    "public/assets/js/billing_inflow.js",
    "public/assets/css/billing.css",
    "public/index.html",
    "public/sw.js",
]


def run(cmd: list[str], check: bool = True) -> subprocess.CompletedProcess:
    print(">", " ".join(cmd))
    return subprocess.run(cmd, cwd=str(ROOT), check=check)


def ssh(remote_cmd: str) -> str:
    cp = subprocess.run(
        ["ssh", "-i", KEY, "-o", "StrictHostKeyChecking=no", f"root@{HOST}", remote_cmd],
        cwd=str(ROOT),
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return cp.stdout


def main() -> int:
    os.chdir(ROOT)
    # shell guard
    run([sys.executable, "tools/shell_guard.py", f"--expect-version={VERSION}"])
    run([sys.executable, "-c", "import py_compile; py_compile.compile('tools/deploy_inflow_fix_20_28_1057.py', doraise=True)"])
    run(["node", "--check", "src/services/inflow-schedule.js"])
    run(["node", "--check", "public/assets/js/billing_inflow.js"])
    run(["node", "tests/unit/inflow-schedule.test.js"])

    print("ssh OK")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-crm-pre-inflow-fix-{stamp}"
    ssh(f"mkdir -p {snap} && tar -C {REMOTE} -czf {snap}/tree.tgz "
        f"src/services/inflow-schedule.js public/assets/js/billing_inflow.js "
        f"public/assets/css/billing.css public/index.html public/sw.js "
        f"&& du -sh {snap}")
    print("snapshot", snap)

    with tempfile.TemporaryDirectory() as td:
        tar_path = Path(td) / "inflow1057.tgz"
        with tarfile.open(tar_path, "w:gz") as tar:
            for rel in CORE:
                p = ROOT / rel
                if not p.exists():
                    raise SystemExit(f"missing {rel}")
                tar.add(p, arcname=rel.replace("\\", "/"))
        run(["scp", "-i", KEY, "-o", "StrictHostKeyChecking=no",
             str(tar_path), f"root@{HOST}:/tmp/inflow1057.tgz"])
        ssh(f"tar -C {REMOTE} -xzf /tmp/inflow1057.tgz && rm -f /tmp/inflow1057.tgz && echo extracted")

    ssh("systemctl restart asgard-crm")
    ok = False
    for i in range(1, 9):
        time.sleep(1.5)
        try:
            out = ssh("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true")
            code = out.strip()
            print(f"try={i} code={code}")
            if code == "200":
                ok = True
                break
        except Exception as e:
            print("health wait", e)
    if not ok:
        print("WARN health not 200 yet")

    run(["scp", "-i", KEY, "-o", "StrictHostKeyChecking=no",
         str(ROOT / "tools" / "_postcheck_inflow_1057.js"),
         f"root@{HOST}:{REMOTE}/tools/_postcheck_inflow_1057.js"])
    check = ssh(f"cd {REMOTE} && node tools/_postcheck_inflow_1057.js")
    print(check)
    sw = ssh(f"grep -o 'SHELL_VERSION=\"[^\"]*\"' {REMOTE}/public/sw.js | head -1")
    print(sw.strip())
    print("DONE deploy", VERSION)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
