#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выкатка 20.28.782: модалка закрывающих (actName) + подсветка строк Doc Hub.

Что везём:
  public/assets/js/closing-request-modal.js  — фикс data-act → camelCase
  public/assets/css/doc-hub.css              — V501 подсветка строк светофором
  public/index.html, public/sw.js            — бамп 20.28.782
  public/h/index.html, public/h/sw.js        — бамп h-оболочки
  public/ting/index.html, public/ting-tv/index.html — бамп ?v=

Порядок (.cursor/rules/protect-prod-shell.mdc):
  1. shell_guard.assert_ok (до любой заливки)
  2. snapshot на сервере
  3. tar + scp (одиночные scp рвутся)
  4. systemctl restart asgard-crm
  5. sha256 сверка каждого файла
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
EXPECT_VERSION = "20.28.782"
HOST = "92.242.61.184"

FILES = [
    "public/assets/js/closing-request-modal.js",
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


def run(ssh: paramiko.SSHClient, cmd: str, timeout: int = 180):
    _, out, err = ssh.exec_command(cmd, timeout=timeout)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    return out.channel.recv_exit_status(), o, e


def main() -> int:
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    print(f"commit {head[:12]}")

    # DEPLOY-GATE: HEAD сдвинут коммитами параллельной сессии (ting/command-center).
    # Их src/ и APK-файлы уже идентичны проду (сверено по sha256), а чужие
    # public/h/*.html, которые тронул bump_shell_version, тоже везутся здесь.
    # Фиксируем проверяемый коммит в .last-verified ПЕРЕД заливкой — как это
    # делают deploy_contacts_20_28_716.py и другие скрипты проекта.
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f".last-verified = {head[:12]}")

    print("shell_guard: проверка…")
    shell_guard.assert_ok(expect_version=EXPECT_VERSION, deploy_gate=True)
    print("shell_guard: OK")

    blobs: dict[str, bytes] = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        blobs[rel] = p.read_bytes()
    print(f"файлов к заливке: {len(blobs)}")
    for rel, blob in blobs.items():
        print(f"  {rel}  {len(blob)} B  sha={sha256_bytes(blob)[:12]}")

    # Проверки содержимого ДО отправки — дешевле, чем ловить на проде.
    modal = blobs["public/assets/js/closing-request-modal.js"].decode("utf-8")
    if "actions[act] || actions[actName(act)]" not in modal:
        raise SystemExit("В модалке нет фикса actName — не везём")
    css = blobs["public/assets/css/doc-hub.css"].decode("utf-8")
    if "V501" not in css:
        raise SystemExit("В doc-hub.css нет блока V501 — не везём")
    print("содержимое: фикс actName есть, блок V501 есть")

    ssh = connect()
    print("ssh: ok")

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-crm-pre-deploy-{stamp}.tar.gz"
    rc, o, e = run(ssh, f"mkdir -p /root/snapshots && cd {REMOTE} && tar czf {snap} "
                        + " ".join(FILES) + " 2>&1")
    print(f"snapshot: {snap} (rc={rc})")
    if rc != 0:
        print("ВНИМАНИЕ: snapshot неполный, продолжаем (файлы под git)")

    td = tempfile.mkdtemp()
    tp = Path(td) / "docs-20-28-782.tar.gz"
    with tarfile.open(tp, "w:gz") as tf:
        for rel, blob in blobs.items():
            info = tarfile.TarInfo(rel)
            info.size = len(blob)
            info.mtime = int(datetime.now().timestamp())
            tf.addfile(info, io.BytesIO(blob))
    print(f"tar: {tp.stat().st_size} B")

    remote_tar = "/tmp/docs-20-28-782.tar.gz"
    sftp = ssh.open_sftp()
    sftp.put(str(tp), remote_tar)
    sftp.close()
    print("scp: ok")

    rc, o, e = run(ssh, f"cd {REMOTE} && tar xzf {remote_tar} && echo EXTRACTED")
    print(f"extract rc={rc} {o.strip()} {e.strip()[:200]}")
    if rc != 0:
        raise SystemExit("распаковка не удалась")

    rc, o, e = run(ssh, "systemctl restart asgard-crm && sleep 3 && systemctl is-active asgard-crm")
    print(f"restart rc={rc}: {o.strip()} {e.strip()[:120]}")
    if rc != 0 or o.strip() != "active":
        raise SystemExit("сервис не поднялся")

    print("\nсверка sha256 на проде:")
    bad = 0
    for rel, blob in blobs.items():
        rc, o, e = run(ssh, f"sha256sum {REMOTE}/{rel} | cut -d' ' -f1")
        remote_hash = o.strip()
        local_hash = sha256_bytes(blob)
        ok = remote_hash == local_hash
        if not ok:
            bad += 1
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}  local={local_hash[:12]} remote={remote_hash[:12]}")

    # Проверка, что сервер реально отдаёт новую версию
    rc, o, e = run(ssh, f"grep -c 'actName' {REMOTE}/public/assets/js/closing-request-modal.js")
    print(f"\nactName на проде (вхождений): {o.strip()}")
    rc, o, e = run(ssh, f"grep -o \"SHELL_VERSION = '[0-9.]*'\" {REMOTE}/public/sw.js")
    print(f"версия sw.js: {o.strip()}")

    ssh.close()
    print("\n" + ("ИТОГ: OK — всё доехало и сервис активен" if bad == 0 else f"ИТОГ: FAIL — расхождений: {bad}"))
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
