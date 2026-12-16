#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1056: пакетный импорт актов ЭДО/1С + V557 на прод.

Scoped: только acts-import контур + shell. deploy-gate HEAD==.last-verified
намеренно выключен (scoped, как inflow).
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
SSH_KEYS = [
    str(Path.home() / ".ssh" / "asgard_crm_deploy"),
    str(Path.home() / ".ssh" / "asgard_crm_migrate"),
]
REMOTE = "/var/www/asgard-crm"
VER = "20.28.1056"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/act-doc-extract.js",
    "src/services/billing-docs.js",
    "src/routes/acts-import.js",
    "src/index.js",
    "migrations/V557__act_import_drafts.sql",
    "migrations/V557__act_import_drafts_down.sql",
    "public/assets/js/billing.js",
    "public/assets/js/billing_acts_import.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "tests/unit/act-doc-extract.test.js",
]


def load_pkey(path: str):
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    return None


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def run(ssh, cmd: str, timeout: int = 180):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    return o.channel.recv_exit_status(), out, err


def connect():
    last = None
    for key_path in SSH_KEYS:
        pkey = load_pkey(key_path)
        if pkey is None:
            continue
        for _attempt in range(1, 12):
            try:
                ssh = paramiko.SSHClient()
                ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
                ssh.connect(
                    SSH_HOST,
                    username=SSH_USER,
                    pkey=pkey,
                    timeout=25,
                    banner_timeout=25,
                    auth_timeout=25,
                )
                print(f"  ssh OK via {Path(key_path).name}")
                return ssh
            except Exception as ex:
                last = ex
                time.sleep(2)
    raise SystemExit(f"ssh fail: {last}")


def main() -> int:
    for rel in CORE:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing {rel}")

    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard {VER}")

    subprocess.check_call(["node", "--check", "src/routes/acts-import.js"], cwd=str(ROOT))
    subprocess.check_call(["node", "--check", "src/services/act-doc-extract.js"], cwd=str(ROOT))
    subprocess.check_call(["node", "--check", "src/services/billing-docs.js"], cwd=str(ROOT))
    subprocess.check_call(["node", "tests/unit/act-doc-extract.test.js"], cwd=str(ROOT))
    print("  PASS unit/syntax")

    ssh = connect()
    try:
        snap = f"/root/snapshots/asgard-crm-pre-acts-import-{STAMP}"
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a "
            f"{REMOTE}/src {REMOTE}/public/index.html {REMOTE}/public/sw.js "
            f"{REMOTE}/public/assets/js/billing.js {REMOTE}/migrations {snap}/ 2>/dev/null; "
            f"du -sh {snap}",
            timeout=600,
        )
        print(f"  snapshot {snap} {(out or err).strip()}")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "core.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in CORE:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(time.time())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-acts-import-{STAMP}.tar.gz"

            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\"; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"mkdir -p {REMOTE}/uploads/act-imports; "
            f"chown -R www-data:www-data {REMOTE}/src {REMOTE}/public {REMOTE}/migrations "
            f"{REMOTE}/uploads/act-imports 2>/dev/null || true; "
            f"echo extracted",
            timeout=300,
        )
        print((out or err)[:800])
        if "extracted" not in out:
            raise SystemExit("extract fail")

        print("=== V557 migration ===")
        code, out, err = run(
            ssh,
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 "
            f"-f {REMOTE}/migrations/V557__act_import_drafts.sql",
            timeout=120,
        )
        print((out or err)[:800])
        if code != 0:
            raise SystemExit("V557 failed")

        # journal (schema varies — best-effort)
        run(
            ssh,
            """PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=0 -c "
            DO \\$\\$
            BEGIN
              IF EXISTS (
                SELECT 1 FROM information_schema.columns
                 WHERE table_name='migrations' AND column_name='filename'
              ) THEN
                INSERT INTO migrations (filename, applied_at)
                SELECT 'V557__act_import_drafts.sql', NOW()
                WHERE NOT EXISTS (
                  SELECT 1 FROM migrations WHERE filename LIKE 'V557%'
                );
              ELSIF EXISTS (
                SELECT 1 FROM information_schema.columns
                 WHERE table_name='migrations' AND column_name='name'
              ) THEN
                INSERT INTO migrations (name, applied_at)
                SELECT 'V557__act_import_drafts', NOW()
                WHERE NOT EXISTS (
                  SELECT 1 FROM migrations WHERE name LIKE 'V557%'
                );
              END IF;
            END \\$\\$;
            SELECT 'act_import_drafts' AS t, count(*) FROM information_schema.tables
             WHERE table_name='act_import_drafts';
            "
            """,
            timeout=60,
        )

        print("=== RESTART ===")
        run(ssh, "systemctl restart asgard-crm", timeout=60)
        code, out, err = run(
            ssh,
            """bash -lc 'for i in 1 2 3 4 5 6 7 8; do
  c=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/api/health || true)
  echo try=$i code=$c
  [ "$c" = "200" ] && break
  sleep 2
done'""",
            timeout=90,
        )
        print(out.strip())
        if "code=200" not in out:
            raise SystemExit("health fail")

        # route present?
        code, out, err = run(
            ssh,
            f"grep -n acts-import {REMOTE}/src/index.js | head -3; "
            f"test -f {REMOTE}/public/assets/js/billing_acts_import.js && echo HAS_JS; "
            f"grep -n billing_acts_import {REMOTE}/public/index.html | head -2; "
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -At -c "
            f"\"SELECT to_regclass('public.act_import_drafts')\"",
            timeout=30,
        )
        print(out.strip())
        if "HAS_JS" not in out or "act_import_drafts" not in out:
            raise SystemExit("post-check fail")

        print(f"\nDONE deploy {VER} + V557")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
