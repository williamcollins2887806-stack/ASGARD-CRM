#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Довозит 4 файла оболочки (h/, ting/, ting-tv/) из HEAD и перезапускает сервис.

Зачем отдельно: `bump_shell_version.js` меняет их вместе с index.html/sw.js, но в
основной коммит они не попали. Post-deploy это поймал: PENDING_DEPLOY на 4 файла.
"""
from __future__ import annotations

import hashlib
import io
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
REMOTE = "/var/www/asgard-crm"
FILES = [
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]


def main() -> int:
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    print(f"commit {head[:12]}")

    key = None
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    if key is None:
        raise SystemExit("не удалось загрузить SSH-ключ")

    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect("92.242.61.184", username="root", pkey=key,
                timeout=25, banner_timeout=25, auth_timeout=25)
    print("ssh: ok")

    td = tempfile.mkdtemp()
    tp = Path(td) / "shell-fix.tar.gz"
    with tarfile.open(tp, "w:gz") as tf:
        for rel in FILES:
            blob = subprocess.check_output(["git", "show", f"{head}:{rel}"], cwd=str(ROOT))
            info = tarfile.TarInfo(rel)
            info.size = len(blob)
            info.mtime = int(datetime.now().timestamp())
            tf.addfile(info, io.BytesIO(blob))

    with ssh.open_sftp() as sftp:
        sftp.put(str(tp), "/tmp/shell-fix.tar.gz")

    def run(cmd, timeout=180):
        _, out, err = ssh.exec_command(cmd, timeout=timeout)
        return out.read().decode("utf-8", "replace"), err.read().decode("utf-8", "replace")

    out, err = run(f"cd {REMOTE} && tar xzf /tmp/shell-fix.tar.gz && rm -f /tmp/shell-fix.tar.gz && echo extracted")
    print(" ", out.strip() or err.strip()[:200])

    bad = []
    for rel in FILES:
        blob = subprocess.check_output(["git", "show", f"{head}:{rel}"], cwd=str(ROOT))
        local = hashlib.md5(blob).hexdigest()
        out, _ = run(f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
        ok = out.strip() == local
        print(("  OK  " if ok else "  BAD ") + rel)
        if not ok:
            bad.append(rel)
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")

    out, err = run("systemctl restart asgard-crm && sleep 8 && systemctl is-active asgard-crm", timeout=240)
    print("  service:", out.strip() or err.strip()[:200])
    out, _ = run("curl -s http://127.0.0.1:3000/api/version", timeout=60)
    print("  version:", out.strip())
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
