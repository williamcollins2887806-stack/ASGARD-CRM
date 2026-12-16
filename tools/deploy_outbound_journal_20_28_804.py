#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.804: outboundAsk + journal mobile-shoulder fix.

1) Frontend: dialer → outboundAsk, no silent mobile fallback.
2) Backend: CRM seed for click-to-call; fold Mango shoulders; isOwnNumber
   before customer link; hide self-leg in GET /calls.
3) SQL cleanup: СВЕЗА phone, parent_call_id on #3377/#3379, initiator #3378.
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

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402
import shell_guard  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.804"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

TAR_FILES = [
    "public/assets/js/phone_core.js",
    "public/assets/js/phone_ui.js",
    "public/assets/js/huginn_dock.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "src/routes/telephony.js",
    "src/pbx/index.js",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/assets/js/phone_core.js", "Браузер не на связи", "no silent mobile"),
    ("public/assets/js/phone_ui.js", "outboundAsk", "dialer ask"),
    ("src/pbx/index.js", "crm_out_", "outbound seed"),
    ("src/routes/telephony.js", "findMobileOutboundParent", "mobile parent"),
    ("src/routes/telephony.js", "ownClientNumber", "own number guard"),
]

CLEANUP_SQL = ROOT / "tmp" / "cleanup_journal_3377.sql"


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def main() -> int:
    for rel in TAR_FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")
    if not CLEANUP_SQL.is_file():
        raise SystemExit(f"missing: {CLEANUP_SQL}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"no marker: {label}")
        print(f"  OK {label}")

    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    (ROOT / "tests" / "reports" / ".last-verified").write_text(head + "\n", encoding="utf-8")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 8):
        try:
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45, banner_timeout=90, auth_timeout=90)
            print(f"ssh ok ({attempt})")
            break
        except Exception as e:
            print(f"ssh fail {attempt}: {e}")
            if attempt == 7:
                raise SystemExit("ssh failed")
            time.sleep(5)

    def run(cmd, check=True, timeout=600):
        print(f"$ {cmd[:240]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:4000])
        if err.strip():
            print(err.rstrip()[:1000], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"exit {code}: {cmd[:120]}")
        return out

    sftp = ssh.open_sftp()
    snap = f"/root/snapshots/asgard-outbound-journal-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} {' '.join(TAR_FILES)} 2>/dev/null || true", check=False)

    tar_path = Path(tempfile.gettempdir()) / f"asgard-outbound-journal-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_FILES:
            tar.add(str(ROOT / rel), arcname=rel.replace("\\", "/"))
    remote_tar = f"/tmp/asgard-outbound-journal-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")

    for rel in TAR_FILES:
        local_md5 = md5((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            remote_md5 = md5(rf.read())
        print(f"  {'OK' if local_md5 == remote_md5 else 'FAIL'} {rel}")
        if local_md5 != remote_md5:
            raise SystemExit(f"md5 {rel}")

    for rel, needle, label in MARKERS:
        safe = needle.replace("'", "'\\''")
        out = run(f"grep -Fc '{safe}' {REMOTE}/{rel} || true", check=False).strip()
        n = int(out.splitlines()[-1]) if out and out.splitlines()[-1].isdigit() else 0
        print(f"  {'OK' if n else 'FAIL'} {label} ({n})")
        if n == 0:
            raise SystemExit(f"marker missing: {label}")

    remote_sql = f"/tmp/cleanup_journal_3377_{STAMP}.sql"
    sftp.put(str(CLEANUP_SQL), remote_sql)
    run(f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f {remote_sql}")

    run("systemctl restart asgard-crm")
    for i in range(1, 12):
        time.sleep(2)
        code = run(
            "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
            check=False,
        ).strip()
        print(f"  health {i}: {code}")
        if code == "200":
            break
    else:
        raise SystemExit("health fail")

    # Post-check: hidden self-legs + SVEZA phone cleared
    run(
        "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -P footer=off -c "
        "\"SELECT id, parent_call_id, user_id, answered_by, client_number, customer_id "
        "FROM call_history WHERE id BETWEEN 3375 AND 3380 ORDER BY id;\""
    )
    run(
        "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -P footer=off -c "
        "\"SELECT id, phone FROM customers WHERE inn = '7706207296';\""
    )

    sftp.close()
    ssh.close()
    print(f"═══ DONE {VER} snap={snap} ═══")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
