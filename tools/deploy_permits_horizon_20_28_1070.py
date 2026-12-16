#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1070: МЛСП/ФСБ истекают ≤3 мес (фильтр Дружины) + крон дайджест 90д.

Scoped: только файлы этой сессии. Дерево грязное (чужой WIP) → deploy_gate=False.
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
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.1070"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/permits-weekly-digest.js",
    "public/assets/js/personnel.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/assets/js/personnel.js", "Истекает МЛСП ≤3 мес", "personnel MLSP 90d label"),
    ("public/assets/js/personnel.js", "Истекает ФСБ ≤3 мес", "personnel FSB 90d label"),
    ("public/assets/js/personnel.js", "(code === 'MLSP_PASS' || code === 'FSB') ? 90 : 30", "personnel 90d horizon"),
    ("src/services/permits-weekly-digest.js", "INTERVAL '90 days'", "digest sql 90d"),
    ("src/services/permits-weekly-digest.js", "Через 1–3 месяца", "digest bucket label"),
    ("src/services/permits-weekly-digest.js", "else if (it.daysLeft <= 90) m2", "digest bucketize 90"),
]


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


def run(ssh, cmd: str, timeout: int = 180):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    return o.channel.recv_exit_status(), out, err


def connect():
    key = load_pkey(SSH_KEY)
    for attempt in range(1, 40):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key,
                        timeout=25, banner_timeout=25, auth_timeout=25)
            print(f"  ssh: подключился с {attempt}-й попытки")
            return ssh
        except Exception as ex:
            if attempt % 5 == 0:
                print(f"  ssh: попытка {attempt} — {type(ex).__name__}: {ex}")
            time.sleep(3)
    raise SystemExit("ssh: не удалось подключиться")


def main() -> int:
    for rel in CORE:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label}")
        print(f"  OK {label}")

    subprocess.check_call(["node", "-c", "src/services/permits-weekly-digest.js"], cwd=str(ROOT))
    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    # Дерево грязное (чужой WIP) → scoped без HEAD gate.
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard {VER}")

    ssh = connect()
    try:
        snap = f"/root/snapshots/asgard-crm-pre-permits-horizon-{STAMP}"
        snap_srcs = " ".join(f"{REMOTE}/{rel}" for rel in CORE)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a --parents {snap_srcs} {snap}/ 2>/dev/null; du -sh {snap}",
            timeout=300,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in CORE:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-permits-horizon-{STAMP}.tar.gz"
            print(f"  tar: {len(CORE)} files, {round(tar_path.stat().st_size / 1024, 1)} КБ")
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"chown www-data:www-data " + " ".join(f"{REMOTE}/{rel}" for rel in CORE) + " 2>/dev/null || true; "
            f"echo '  extracted'",
            timeout=600,
        )
        print(out.strip() or err.strip()[:500])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        bad = []
        for rel in CORE:
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(CORE)} files")

        checks = ["from pathlib import Path", f"root=Path({REMOTE!r})", "bad=[]"]
        for rel, needle, label in MARKERS:
            checks.append(
                f"t=(root/{rel!r}).read_text(encoding='utf-8',errors='replace'); "
                f"ok={needle!r} in t; print(('OK' if ok else 'FAIL'), {label!r}); "
                f"bad.append({rel!r}) if not ok else None")
        checks.append("raise SystemExit('marker fail') if bad else print('MARKERS_OK')")
        remote_py = f"/tmp/permits-horizon-markers-{STAMP}.py"
        with ssh.open_sftp() as sftp:
            with sftp.file(remote_py, "w") as rf:
                rf.write("\n".join(checks) + "\n")
        _, out, err = run(ssh, f"python3 {remote_py}", timeout=60)
        print(out.strip() or err.strip()[:400])
        if "MARKERS_OK" not in out:
            raise SystemExit("remote markers failed")

        print("=== RESTART ===")
        code, out, err = run(ssh, "systemctl restart asgard-crm", timeout=120)
        if code != 0:
            raise SystemExit(f"restart failed: {err or out}")
        health = ""
        for i in range(1, 9):
            time.sleep(2)
            _, health, _ = run(
                ssh,
                "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
                timeout=30,
            )
            print(f"  health try {i}: {health.strip()}")
            if health.strip() == "200":
                break
        if health.strip() != "200":
            raise SystemExit("health not 200 after restart")

        _, active, _ = run(ssh, "systemctl is-active asgard-crm", timeout=30)
        print(f"  systemd: {active.strip()}")

        _, journal, _ = run(
            ssh,
            "journalctl -u asgard-crm -n 40 --no-pager | tail -n 40",
            timeout=60,
        )
        low = journal.lower()
        if "databaseerror" in low or "uncaught" in low:
            print(journal[-1500:])
            raise SystemExit("fresh errors in journal")
        print("  journal: no DatabaseError/uncaught in last 40 lines")

        _, shell_probe, _ = run(
            ssh,
            f"grep -o \"SHELL_VERSION = '{VER}'\" {REMOTE}/public/sw.js | head -1; "
            f"grep -o \"ASGARD_SHELL_VERSION = '{VER}'\" {REMOTE}/public/index.html | head -1; "
            f"curl -s -o /dev/null -w '%{{http_code}}' https://asgard-crm.ru/assets/js/personnel.js || true",
            timeout=60,
        )
        print(f"  probe:\n{shell_probe.strip()}")

        print(f"=== DEPLOY OK {VER} ===")
        print(f"  snapshot: {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
