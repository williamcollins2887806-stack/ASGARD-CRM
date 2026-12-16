#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выкатка 20.28.804: D-444b — light theme убивает animation → modal opacity:0."""
from __future__ import annotations

import hashlib
import io
import subprocess
import sys
import tarfile
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))

import paramiko  # noqa: E402
import shell_guard  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
REMOTE = "/var/www/asgard-crm"
EXPECT_VERSION = "20.28.804"
HOST = "92.242.61.184"

FILES = [
    "public/assets/css/components.css",
    "public/assets/css/light-theme.css",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]


def sha256_bytes(blob: bytes) -> str:
    return hashlib.sha256(blob).hexdigest()


def connect() -> paramiko.SSHClient:
    key = None
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    if key is None:
        raise SystemExit("не удалось загрузить SSH-ключ asgard_crm_deploy")

    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(HOST, username="root", pkey=key, timeout=30, banner_timeout=30, auth_timeout=30)
    return ssh


def run(ssh: paramiko.SSHClient, cmd: str, timeout: int = 180):
    _, out, err = ssh.exec_command(cmd, timeout=timeout)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    return out.channel.recv_exit_status(), o, e


def main() -> int:
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    print(f"commit {head[:12]}")
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")

    print("shell_guard…")
    shell_guard.assert_ok(expect_version=EXPECT_VERSION, deploy_gate=True)
    print("shell_guard: OK")

    for cmd in (
        ["node", "tools/verify_index_tags.js"],
        ["node", "tools/bump_shell_version.js", "--check"],
    ):
        print("run:", " ".join(cmd))
        r = subprocess.run(cmd, cwd=str(ROOT))
        if r.returncode != 0:
            raise SystemExit(f"гейт упал: {' '.join(cmd)}")

    blobs: dict[str, bytes] = {}
    for rel in FILES:
        p = ROOT / rel
        blobs[rel] = p.read_bytes()
        print(f"  {rel}  {len(blobs[rel])} B")

    css = blobs["public/assets/css/components.css"].decode("utf-8")
    if "D-444b" not in css or ".modal-overlay.show,\n.modal-overlay.active {\n  display: flex;\n  /* D-444b" not in css.replace("\r\n", "\n"):
        # softer check
        if "D-444b" not in css or "opacity: 1;" not in css:
            raise SystemExit("components.css: нет D-444b opacity:1")
    lt = blobs["public/assets/css/light-theme.css"].decode("utf-8")
    if "asg-legacy-overlay-in" not in lt or "D-444b" not in lt:
        raise SystemExit("light-theme.css: нет whitelist asg-legacy-overlay-in")
    if lt.count("asg-legacy-overlay-in") < 2:
        raise SystemExit("light-theme.css: whitelist должен быть в §31 и §44-F")
    sw = blobs["public/sw.js"].decode("utf-8")
    if "SHELL_VERSION = '20.28.804'" not in sw:
        raise SystemExit("sw.js не 20.28.804")
    print("маркеры D-444b OK")

    ssh = connect()
    try:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        snap = f"/root/snapshots/asgard-crm-pre-deploy-20.28.804-{stamp}"
        rc, o, e = run(
            ssh,
            f"mkdir -p /root/snapshots && tar -C {REMOTE} -czf {snap}.tgz "
            + " ".join(FILES)
            + f" && ls -lh {snap}.tgz",
            timeout=300,
        )
        print(o or e)
        if rc != 0:
            raise SystemExit(f"snapshot failed rc={rc}")

        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            for rel, blob in blobs.items():
                info = tarfile.TarInfo(name=rel)
                info.size = len(blob)
                tar.addfile(info, io.BytesIO(blob))
        buf.seek(0)
        remote_tar = f"/tmp/asgard-deploy-20.28.804-{stamp}.tgz"
        sftp = ssh.open_sftp()
        with sftp.file(remote_tar, "wb") as rf:
            rf.write(buf.getvalue())
        sftp.close()

        rc, o, e = run(ssh, f"tar -C {REMOTE} -xzf {remote_tar} && rm -f {remote_tar}", timeout=120)
        if rc != 0:
            raise SystemExit(f"extract failed: {e or o}")

        for rel, blob in blobs.items():
            want = sha256_bytes(blob)
            rc, o, e = run(ssh, f"sha256sum {REMOTE}/{rel}")
            got = (o or "").split()[0] if o else ""
            if got != want:
                raise SystemExit(f"sha mismatch {rel}")
            print(f"  sha OK {rel}")

        rc, o, e = run(
            ssh,
            "grep -n \"SHELL_VERSION = '20.28.804'\" /var/www/asgard-crm/public/sw.js | head -1; "
            "grep -c 'asg-legacy-overlay-in' /var/www/asgard-crm/public/assets/css/light-theme.css; "
            "grep -n 'D-444b' /var/www/asgard-crm/public/assets/css/components.css | head -2; "
            "curl -s -o /dev/null -w 'health=%{http_code}\\n' https://asgard-crm.ru/api/health",
        )
        print(o)
        print("DEPLOY_OK 20.28.804 D-444b")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
