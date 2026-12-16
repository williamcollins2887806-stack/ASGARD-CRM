#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy /v2/ Personnel chunk after 20.28.1070 (МЛСП/ФСБ ≤3 мес)."""
from __future__ import annotations

import hashlib
import io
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

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
LIST_FILE = ROOT / "tmp" / "_v2_deploy_list.txt"
MARKER_CHUNK = "public/v2/assets/index-_0nPSSKY.js"
NEEDLE = "≤3 мес"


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
    if not LIST_FILE.is_file():
        raise SystemExit(f"нет списка: {LIST_FILE} — сначала node tmp/_chk_v2_personnel.js")
    files = [ln.strip().replace("\\", "/") for ln in LIST_FILE.read_text(encoding="utf-8").splitlines() if ln.strip()]
    if "public/v2/index.html" not in files:
        raise SystemExit("в списке нет public/v2/index.html")
    if MARKER_CHUNK not in files:
        raise SystemExit(f"в списке нет {MARKER_CHUNK}")
    for rel in files:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    chunk = (ROOT / MARKER_CHUNK).read_text(encoding="utf-8", errors="replace")
    if NEEDLE not in chunk:
        raise SystemExit(f"нет маркера {NEEDLE!r} в {MARKER_CHUNK}")
    print(f"  OK local marker in {MARKER_CHUNK}")
    print(f"  files: {len(files)}")

    ssh = connect()
    try:
        snap = f"/root/snapshots/asgard-crm-pre-v2-personnel-{STAMP}"
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a {REMOTE}/public/v2/index.html {snap}/ 2>/dev/null || true; "
            f"mkdir -p {snap}/assets && "
            f"cp -a {REMOTE}/public/v2/assets/index-_0nPSSKY.js {snap}/assets/ 2>/dev/null || true; "
            f"cp -a {REMOTE}/public/v2/assets/index-DUVmBoiO.js {snap}/assets/ 2>/dev/null || true; "
            f"du -sh {snap}",
            timeout=300,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "v2.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in files:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-v2-personnel-{STAMP}.tar.gz"
            print(f"  tar: {len(files)} files, {round(tar_path.stat().st_size / 1048576, 2)} МБ")
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"chown -R www-data:www-data {REMOTE}/public/v2 2>/dev/null || true; "
            f"echo '  extracted'",
            timeout=900,
        )
        print(out.strip() or err.strip()[:500])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        for rel in ("public/v2/index.html", MARKER_CHUNK):
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            if local != out.strip():
                raise SystemExit(f"md5 mismatch: {rel}")
        print("  OK md5 index.html + Personnel chunk")

        _, out, err = run(
            ssh,
            f"python3 -c \"from pathlib import Path; t=Path({REMOTE + '/' + MARKER_CHUNK!r}).read_text(encoding='utf-8',errors='replace'); "
            f"print('OK marker' if {NEEDLE!r} in t else 'FAIL marker')\"",
            timeout=60,
        )
        print(out.strip() or err.strip()[:300])
        if "OK marker" not in out:
            raise SystemExit("remote v2 marker failed")

        _, code_http, _ = run(
            ssh,
            "curl -s -o /dev/null -w '%{http_code}' https://asgard-crm.ru/v2/ || true; echo; "
            f"curl -s -o /dev/null -w '%{{http_code}}' https://asgard-crm.ru/{MARKER_CHUNK[len('public/'):]} || true",
            timeout=60,
        )
        print(f"  http:\n{code_http.strip()}")

        print(f"=== V2 DEPLOY OK ===")
        print(f"  snapshot: {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
