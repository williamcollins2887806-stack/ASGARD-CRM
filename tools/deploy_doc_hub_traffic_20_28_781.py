#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""V501: выкатка подсветки строк светофором в Doc Hub (shell 20.28.781).

Что везём:
  public/assets/css/doc-hub.css  — сам фикс (ячейки прозрачны, заливка на tr,
                                   sticky «Действия» непрозрачна, hover углубляет
                                   цвет статуса, усилены селекторы для светлой темы)
  public/index.html, public/sw.js, public/h/*, public/ting/*, public/ting-tv/*
                                 — бамп версии оболочки (bump_shell_version.js)

Порядок (по .cursor/rules/protect-prod-shell.mdc):
  1. shell_guard.assert_ok  — до любой заливки
  2. snapshot на сервере    — /root/snapshots/asgard-crm-pre-deploy-*
  3. tar + scp              — одиночные scp рвутся, поэтому tar
  4. systemctl restart asgard-crm
  5. проверка: файл на проде == локальный (sha256)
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
import shell_guard  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
REMOTE = "/var/www/asgard-crm"
EXPECT_VERSION = "20.28.781"
HOST = "92.242.61.184"

FILES = [
    "public/assets/css/doc-hub.css",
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


def run(ssh: paramiko.SSHClient, cmd: str, timeout: int = 180) -> tuple[int, str, str]:
    _, out, err = ssh.exec_command(cmd, timeout=timeout)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    return out.channel.recv_exit_status(), o, e


def main() -> int:
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    print(f"commit {head[:12]}")

    # 1. Гейт оболочки — падает, если что-то не так с кодировкой/версиями/тегами
    print("shell_guard: проверка…")
    shell_guard.assert_ok(expect_version=EXPECT_VERSION, deploy_gate=True)
    print("shell_guard: OK")

    # Собираем содержимое из РАБОЧЕГО дерева (не из git: правка ещё не в коммите)
    blobs: dict[str, bytes] = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        blobs[rel] = p.read_bytes()
    print(f"файлов к заливке: {len(blobs)}")
    for rel, blob in blobs.items():
        print(f"  {rel}  {len(blob)} B  sha={sha256_bytes(blob)[:12]}")

    ssh = connect()
    print("ssh: ok")

    # 2. Snapshot
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-crm-pre-deploy-{stamp}.tar.gz"
    rc, o, e = run(ssh, f"mkdir -p /root/snapshots && cd {REMOTE} && tar czf {snap} "
                        f"public/assets/css/doc-hub.css public/index.html public/sw.js 2>&1")
    print(f"snapshot: {snap} (rc={rc}) {e.strip()[:120]}")
    if rc != 0:
        print("ВНИМАНИЕ: snapshot не создан, продолжаем (файлы под git)")

    # 3. tar + scp
    td = tempfile.mkdtemp()
    tp = Path(td) / "dochub-traffic-20-28-781.tar.gz"
    with tarfile.open(tp, "w:gz") as tf:
        for rel, blob in blobs.items():
            info = tarfile.TarInfo(rel)
            info.size = len(blob)
            info.mtime = int(datetime.now().timestamp())
            tf.addfile(info, io.BytesIO(blob))
    print(f"tar: {tp.stat().st_size} B")

    remote_tar = "/tmp/dochub-traffic-20-28-781.tar.gz"
    sftp = ssh.open_sftp()
    sftp.put(str(tp), remote_tar)
    sftp.close()
    print("scp: ok")

    rc, o, e = run(ssh, f"cd {REMOTE} && tar xzf {remote_tar} && echo EXTRACTED")
    print(f"extract rc={rc} {o.strip()} {e.strip()[:200]}")
    if rc != 0:
        raise SystemExit("распаковка не удалась")

    # 4. Рестарт
    rc, o, e = run(ssh, "systemctl restart asgard-crm && sleep 3 && systemctl is-active asgard-crm")
    print(f"restart rc={rc}: {o.strip()} {e.strip()[:120]}")
    if rc != 0 or o.strip() != "active":
        raise SystemExit("сервис не поднялся")

    # 5. Сверка sha256 на проде
    print("\nсверка файлов на проде:")
    bad = 0
    for rel, blob in blobs.items():
        rc, o, e = run(ssh, f"sha256sum {REMOTE}/{rel} | cut -d' ' -f1")
        remote_hash = o.strip()
        local_hash = sha256_bytes(blob)
        ok = remote_hash == local_hash
        if not ok:
            bad += 1
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}  local={local_hash[:12]} remote={remote_hash[:12]}")

    ssh.close()
    print("\n" + ("ИТОГ: OK — всё доехало и сервис активен" if bad == 0 else f"ИТОГ: FAIL — расхождений: {bad}"))
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
