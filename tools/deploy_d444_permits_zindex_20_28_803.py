#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выкатка 20.28.803: D-444 — модалка допусков уходит под .bc-bar (z-index).

Только фронт-ассеты + бамп оболочки. Backend не трогаем, restart не нужен.
"""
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
EXPECT_VERSION = "20.28.803"
HOST = "92.242.61.184"

FILES = [
    "public/assets/js/permits.js",
    "public/assets/js/ui.js",
    "public/assets/css/components.css",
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
    print(f".last-verified = {head[:12]}")

    print("shell_guard: проверка…")
    shell_guard.assert_ok(expect_version=EXPECT_VERSION, deploy_gate=True)
    print("shell_guard: OK")

    for cmd in (
        ["node", "tools/verify_index_tags.js"],
        ["node", "tools/verify_vendor_bundles.js"],
        ["node", "tools/bump_shell_version.js", "--check"],
    ):
        print("run:", " ".join(cmd))
        r = subprocess.run(cmd, cwd=str(ROOT))
        if r.returncode != 0:
            raise SystemExit(f"гейт упал: {' '.join(cmd)}")

    blobs: dict[str, bytes] = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        blobs[rel] = p.read_bytes()
        print(f"  {rel}  {len(blobs[rel])} B  sha={sha256_bytes(blobs[rel])[:12]}")

    permits = blobs["public/assets/js/permits.js"].decode("utf-8")
    if "function liftLegacyOverlay" not in permits:
        raise SystemExit("permits.js: нет liftLegacyOverlay")
    if permits.count("liftLegacyOverlay(") < 6:
        raise SystemExit(f"permits.js: мало вызовов liftLegacyOverlay ({permits.count('liftLegacyOverlay(')})")
    ui = blobs["public/assets/js/ui.js"].decode("utf-8")
    if "D-444" not in ui or "el.style.zIndex" not in ui:
        raise SystemExit("ui.js: нет D-444 zIndex в openLegacyOverlay")
    css = blobs["public/assets/css/components.css"].decode("utf-8")
    if "z-index: 10000;" not in css or "D-444" not in css:
        raise SystemExit("components.css: нет z-index: 10000 / D-444")
    sw = blobs["public/sw.js"].decode("utf-8")
    if "SHELL_VERSION = '20.28.803'" not in sw:
        raise SystemExit("sw.js: версия не 20.28.803")
    print("содержимое: маркеры D-444 на месте")

    ssh = connect()
    try:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        snap = f"/root/snapshots/asgard-crm-pre-deploy-20.28.803-{stamp}"
        print(f"snapshot → {snap}")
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
        remote_tar = f"/tmp/asgard-deploy-20.28.803-{stamp}.tgz"
        sftp = ssh.open_sftp()
        with sftp.file(remote_tar, "wb") as rf:
            rf.write(buf.getvalue())
        sftp.close()
        print(f"uploaded {remote_tar} ({buf.getbuffer().nbytes} B)")

        rc, o, e = run(ssh, f"tar -C {REMOTE} -xzf {remote_tar} && rm -f {remote_tar}", timeout=120)
        if rc != 0:
            raise SystemExit(f"extract failed: {e or o}")
        print("extract: OK")

        for rel, blob in blobs.items():
            want = sha256_bytes(blob)
            rc, o, e = run(ssh, f"sha256sum {REMOTE}/{rel}")
            got = (o or "").split()[0] if o else ""
            if got != want:
                raise SystemExit(f"sha mismatch {rel}: local={want[:12]} prod={got[:12]}")
            print(f"  sha OK {rel}")

        rc, o, e = run(
            ssh,
            "grep -n \"SHELL_VERSION = '20.28.803'\" /var/www/asgard-crm/public/sw.js | head -1; "
            "grep -c liftLegacyOverlay /var/www/asgard-crm/public/assets/js/permits.js; "
            "grep -n 'z-index: 10000' /var/www/asgard-crm/public/assets/css/components.css | head -3; "
            "curl -s -o /dev/null -w 'health=%{http_code}\\n' http://127.0.0.1:3000/api/health",
        )
        print(o)

        print("DEPLOY_OK 20.28.803 D-444 (static, no restart)")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
