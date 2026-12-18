#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1109: Мимир + общая папка офиса (чтение/запись/правка) + OCR-страницы."""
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
VER = "20.28.1110"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    # общая папка офиса (единый jail + операции Мимира)
    "src/services/shared-drive-fs.js",
    "src/services/shared-drive-ops.js",
    "src/services/office-build.js",
    "src/services/invoice-doc-text.js",
    "src/services/pdf-ocr.js",
    "src/routes/shared-drive.js",
    # Мимир: инструменты общей папки, каталог, контракты, промпт, реестр
    "src/services/mimir-agent-tools.js",
    "src/services/mimir-crm-manifest.js",
    "src/services/mimir-crm-catalog.gen.js",
    "src/services/mimir-chat.js",
    "src/routes/mimir_chat_api.js",
    "src/services/mimir-tools-registry.js",
    # фронт: русские названия шагов и прогресс OCR
    "public/assets/js/mimir_stream_names.js",
    "public/assets/js/mimir_chat_app.js",
    # мобильный бандл (прогресс OCR)
    "public/m/index.html",
    "public/m/assets/Mimir-DrfCVQzv.js",
    # оболочка: версия
    "public/index.html",
    "public/sw.js",
    "public/h/sw.js",
    "public/h/index.html",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    # тесты
    "tests/mimir-shared-drive.test.js",
    "tests/mimir-ocr-progress.test.js",
]

MARKERS = [
    ("src/routes/shared-drive.js", "shared-drive-fs", "роут на единый jail"),
    ("src/services/shared-drive-fs.js", "canAccessRole", "роли общей папки"),
    ("src/services/shared-drive-ops.js", "editFile", "правка файлов"),
    ("src/services/office-build.js", "buildPdfBuffer", "сборка PDF"),
    ("src/services/mimir-agent-tools.js", "list_shared_drive", "инструмент листинга"),
    ("src/services/mimir-agent-tools.js", "edit_shared_file", "инструмент правки"),
    ("src/services/mimir-crm-manifest.js", "shared-drive.search", "ядро манифеста"),
    ("src/services/mimir-crm-catalog.gen.js", "/api/shared-drive/search", "каталог"),
    ("src/services/mimir-chat.js", "ОБЩАЯ ПАПКА ОФИСА", "промпт"),
    ("src/routes/mimir_chat_api.js", "write_shared_file", "заголовки подтверждения"),
    ("src/services/mimir-tools-registry.js", "list_shared_drive", "реестр"),
    ("public/assets/js/mimir_stream_names.js", "list_shared_drive", "названия шагов"),
    ("src/services/pdf-ocr.js", "emitProgress", "прогресс OCR"),
    ("src/routes/mimir_chat_api.js", "type: 'progress'", "SSE progress"),
    ("public/assets/js/mimir_chat_app.js", "obj.type === 'progress'", "десктоп progress"),
    ("public/m/assets/Mimir-DrfCVQzv.js", "progress", "мобильный progress"),
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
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


def main() -> int:
    for rel in FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard {VER}")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-shared-drive-{STAMP}"
        snap_srcs = " ".join(f"{REMOTE}/{rel}" for rel in FILES)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a --parents {snap_srcs} {snap}/ 2>/dev/null; du -sh {snap}",
            timeout=180,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in FILES:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-shared-drive-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"chown www-data:www-data " + " ".join(f"{REMOTE}/{rel}" for rel in FILES) + " 2>/dev/null || true; "
            f"echo '  extracted'",
            timeout=300,
        )
        print(out.strip() or err.strip()[:500])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        bad = []
        for rel in FILES:
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(FILES)} files")

        run(ssh, "systemctl restart asgard-crm", timeout=120)
        print("  restarted")

        health = ""
        for _ in range(20):
            time.sleep(2)
            _, health, _ = run(
                ssh, "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true", timeout=30
            )
            if health.strip() == "200":
                break
        print(f"  health: {health.strip()}")
        if health.strip() != "200":
            raise SystemExit("health check failed")
        print(f"=== DEPLOY OK {VER} ===")
        print(f"  snapshot: {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
