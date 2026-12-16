#!/usr/bin/env python3
# -*- coding: utf-8 -*-
from __future__ import annotations
import subprocess, sys, tarfile, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOST = "92.242.61.184"
REMOTE = "/var/www/asgard-crm"
KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
CORE = [
    "public/assets/js/billing.js",
    "public/assets/js/billing_inflow.js",
    "public/index.html",
    "public/sw.js",
    "tools/_mark_legacy_paid.js",
    "tools/_inflow_kpi_snap.js",
]


def run(cmd):
    print(">", " ".join(cmd))
    subprocess.run(cmd, cwd=str(ROOT), check=True)


def ssh(cmd: str) -> str:
    cp = subprocess.run(
        ["ssh", "-i", KEY, "-o", "StrictHostKeyChecking=no", f"root@{HOST}", cmd],
        cwd=str(ROOT), check=True, capture_output=True, text=True,
        encoding="utf-8", errors="replace",
    )
    return cp.stdout


def main():
    run([sys.executable, "tools/shell_guard.py", "--expect-version=20.28.1058"])
    stamp = time.strftime("%Y%m%d-%H%M%S")
    ssh(
        f"mkdir -p /root/snapshots/asgard-crm-pre-bill-1058-{stamp} && "
        f"tar -C {REMOTE} -czf /root/snapshots/asgard-crm-pre-bill-1058-{stamp}/t.tgz "
        f"public/assets/js/billing.js public/assets/js/billing_inflow.js "
        f"public/index.html public/sw.js"
    )
    with tempfile.TemporaryDirectory() as td:
        tar_path = Path(td) / "b.tgz"
        with tarfile.open(tar_path, "w:gz") as tar:
            for rel in CORE:
                tar.add(ROOT / rel, arcname=rel)
        run(["scp", "-i", KEY, "-o", "StrictHostKeyChecking=no",
             str(tar_path), f"root@{HOST}:/tmp/b1058.tgz"])
        ssh(f"tar -C {REMOTE} -xzf /tmp/b1058.tgz && rm -f /tmp/b1058.tgz")
    ssh("systemctl restart asgard-crm")
    for i in range(1, 8):
        time.sleep(1.2)
        code = ssh("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true").strip()
        print(f"try={i} code={code}")
        if code == "200":
            break
    print(ssh(f"cd {REMOTE} && node tools/_mark_legacy_paid.js --apply"))
    print(ssh(f"cd {REMOTE} && node tools/_inflow_kpi_snap.js"))
    print("DONE 20.28.1058")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
