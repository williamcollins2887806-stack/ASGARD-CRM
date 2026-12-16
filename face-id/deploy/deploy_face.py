#!/usr/bin/env python3
"""Заливка стенда Face ID на прод и запуск install.sh.

    python deploy/deploy_face.py            # tar + scp + install
    python deploy/deploy_face.py --dry-run  # только показать, что уедет

Не трогает CRM: код едет в /opt/asgard-face, база — в /var/lib/asgard-face,
nginx получает один include-блок (с бэкапом конфига).
"""

from __future__ import annotations

import argparse
import fnmatch
import subprocess
import sys
import tarfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOST = "root@92.242.61.184"
KEY = Path.home() / ".ssh" / "asgard_crm_deploy"
REMOTE_DIR = "/opt/asgard-face"

EXCLUDE_DIRS = {".venv", "data", "models", "__pycache__", "_shots", ".pytest_cache", "tests/fixtures"}
EXCLUDE_PATTERNS = ["*.pyc", "*.part", "*.zip", "face.sqlite*", "*.log"]


def ssh(cmd: str, *, check: bool = True, capture: bool = False) -> subprocess.CompletedProcess:
    args = [
        "ssh", "-i", str(KEY), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no",
        HOST, cmd,
    ]
    return subprocess.run(args, check=check, text=True, capture_output=capture)


def scp(local: Path, remote: str) -> None:
    subprocess.run(
        ["scp", "-i", str(KEY), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no",
         str(local), f"{HOST}:{remote}"],
        check=True,
    )


def _excluded(rel: str, name: str) -> bool:
    for part in EXCLUDE_DIRS:
        if rel == part or rel.startswith(part + "/"):
            return True
    return any(fnmatch.fnmatch(name, pat) for pat in EXCLUDE_PATTERNS)


def build_tar(out: Path) -> tuple[Path, int]:
    files = 0
    with tarfile.open(out, "w:gz") as tf:
        for path in ROOT.rglob("*"):
            if path.is_dir():
                continue
            rel = path.relative_to(ROOT).as_posix()
            if _excluded(rel, path.name):
                continue
            tf.add(path, arcname=rel)
            files += 1
    return out, files


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--skip-install", action="store_true")
    args = ap.parse_args()

    if not KEY.exists():
        print(f"Нет ключа {KEY}", file=sys.stderr)
        return 1

    tar_path = ROOT.parent / f"_face_deploy_{int(time.time())}.tar.gz"
    print("Сборка архива…")
    path, count = build_tar(tar_path)
    size_mb = path.stat().st_size / (1 << 20)
    print(f"  {path.name}: {count} файлов, {size_mb:.1f} МБ")

    if args.dry_run:
        with tarfile.open(path) as tf:
            names = sorted(tf.getnames())
        print("\nСодержимое:")
        for n in names:
            print("  " + n)
        path.unlink(missing_ok=True)
        return 0

    print("Проверка сервера…")
    ssh("echo ok; python3 -V; systemctl is-active nginx")

    print("Заливка…")
    scp(path, "/tmp/face-deploy.tar.gz")
    ssh(
        "set -e; "
        f"mkdir -p {REMOTE_DIR}; "
        f"tar xzf /tmp/face-deploy.tar.gz -C {REMOTE_DIR}; "
        "rm -f /tmp/face-deploy.tar.gz; "
        f"chown -R www-data:www-data {REMOTE_DIR}; "
        f"ls {REMOTE_DIR}"
    )
    path.unlink(missing_ok=True)

    if args.skip_install:
        print("install.sh пропущен (--skip-install)")
        return 0

    print("Установка (venv, модели, systemd, nginx)…")
    res = ssh(f"bash {REMOTE_DIR}/deploy/install.sh", check=False, capture=True)
    print(res.stdout)
    if res.stderr:
        print(res.stderr, file=sys.stderr)
    return res.returncode


if __name__ == "__main__":
    raise SystemExit(main())
