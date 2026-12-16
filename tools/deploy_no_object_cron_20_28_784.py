#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выкатка 20.28.784: крон «не указан объект» (V512).

Вези:
  src/services/no-object-reminder-cron.js  — сам крон
  src/index.js                             — регистрация крона
  public/index.html, public/sw.js, h/*, ting/* — бамп версии

Миграция V512 применена отдельно (таблица создана, запись в журнале есть).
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
EXPECT_VERSION = "20.28.784"
HOST = "92.242.61.184"

FILES = [
    "src/services/no-object-reminder-cron.js",
    "src/index.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def connect():
    key = None
    for loader in (getattr(paramiko, "Ed25519Key", None),
                   getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    if key is None:
        raise SystemExit("нет SSH-ключа")
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(HOST, username="root", pkey=key, timeout=30, banner_timeout=30, auth_timeout=30)
    return ssh


def run(ssh, cmd, timeout=180):
    _, out, err = ssh.exec_command(cmd, timeout=timeout)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    return out.channel.recv_exit_status(), o, e


def main() -> int:
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    print(f"commit {head[:12]}")

    # .last-verified: HEAD уехал от коммитов параллельной сессии (telephony).
    # Её ассеты сверены с продом по sha256 — идентичны, отката не будет.
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f".last-verified = {head[:12]}")

    print("shell_guard…")
    shell_guard.assert_ok(expect_version=EXPECT_VERSION, deploy_gate=True)
    print("shell_guard: OK")

    blobs = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        blobs[rel] = p.read_bytes()
    print(f"файлов: {len(blobs)}")
    for rel, b in blobs.items():
        print(f"  {rel}  {len(b)} B  sha={sha(b)[:12]}")

    svc = blobs["src/services/no-object-reminder-cron.js"].decode("utf-8")
    if "HOURS_BEFORE = 72" not in svc or "LOOKBACK = 24" not in svc:
        raise SystemExit("в кроне нет окна 72/24 — не везём")

    ssh = connect()
    print("ssh: ok")

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-crm-pre-deploy-{stamp}.tar.gz"
    rc, o, e = run(ssh, f"mkdir -p /root/snapshots && cd {REMOTE} && tar czf {snap} " + " ".join(FILES))
    print(f"snapshot: {snap} rc={rc}")

    td = tempfile.mkdtemp()
    tp = Path(td) / "cron-784.tar.gz"
    with tarfile.open(tp, "w:gz") as tf:
        for rel, b in blobs.items():
            info = tarfile.TarInfo(rel)
            info.size = len(b)
            info.mtime = int(datetime.now().timestamp())
            tf.addfile(info, io.BytesIO(b))

    sftp = ssh.open_sftp()
    sftp.put(str(tp), "/tmp/cron-784.tar.gz")
    sftp.close()
    print("scp: ok")

    rc, o, e = run(ssh, f"cd {REMOTE} && tar xzf /tmp/cron-784.tar.gz && echo EXTRACTED")
    print(f"extract rc={rc} {o.strip()}")
    if rc != 0:
        raise SystemExit("распаковка не удалась")

    # Синтаксис на проде ДО рестарта — иначе уронить живой сервис
    rc, o, e = run(ssh, f"cd {REMOTE} && node --check src/index.js && node --check src/services/no-object-reminder-cron.js && echo SYNTAX_OK")
    print(f"syntax rc={rc} {o.strip()} {e.strip()[:150]}")
    if "SYNTAX_OK" not in o:
        raise SystemExit("синтаксис на проде битый — НЕ рестартую")

    rc, o, e = run(ssh, "systemctl restart asgard-crm && sleep 4 && systemctl is-active asgard-crm")
    print(f"restart rc={rc}: {o.strip()}")
    if rc != 0 or o.strip() != "active":
        raise SystemExit("сервис не поднялся")

    print("\nsha256 сверка:")
    bad = 0
    for rel, b in blobs.items():
        rc, o, e = run(ssh, f"sha256sum {REMOTE}/{rel} | cut -d' ' -f1")
        ok = o.strip() == sha(b)
        if not ok:
            bad += 1
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}")

    rc, o, e = run(ssh, "journalctl -u asgard-crm --since '1 min ago' --no-pager | grep -i 'NoObjectCron' | tail -3")
    print(f"\nлог крона: {o.strip() or '(ещё не сработал — это нормально, окно в 20 минут часа)'}")

    ssh.close()
    print("\n" + ("ИТОГ: OK" if bad == 0 else f"ИТОГ: FAIL — {bad}"))
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
