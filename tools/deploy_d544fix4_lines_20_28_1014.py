#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1014: V544-fix4 — разбор позиций, где pdf-parse склеил столбцы.

Корень жалобы Морозова: pdf-parse отдаёт строку позиции БЕЗ пробелов между
столбцами — «1 шт.2 734,00222 734,00» (1 | шт | 2 734,00 | 22 | 2 734,00).
Старый парсер такую строку не видел и шёл эвристикой: склеивал цену 2 734
с количеством 24 → 222 734 ₽. Сумма позиций 227 300 против 6 235 в счёте,
и гейт items_sum_mismatch блокировал отправку.

Что везём:
  • src/services/invoice-extract.js — паттерн D (разбор склеенных столбцов),
    наименование собирается из предыдущих строк, дедуп по (имя+цена+сумма),
    проверка qty × price = sum для каждой позиции;
  • tools/refix_invoice_lines.js — пересборка позиций существующих заявок;
  • оболочка ?v=20.28.1014.

Позиции уже исправленных заявок (#513/#514/#515/#517) починены отдельным
прогоном tools/refix_invoice_lines.js --apply ДО этого деплоя.

Запуск: python tools/deploy_d544fix4_lines_20_28_1014.py
"""
from __future__ import annotations

import hashlib
import io
import sys
import tarfile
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
VER = "20.28.1014"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/invoice-extract.js",
    "tools/refix_invoice_lines.js",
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
    ("src/services/invoice-extract.js", "Паттерн D", "парсер: склеенные столбцы"),
    ("src/services/invoice-extract.js", "prevLines", "парсер: имя из строк выше"),
    ("tools/refix_invoice_lines.js", "REFIX", "скрипт пересборки позиций"),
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


def run(ssh, cmd: str, timeout: int = 240):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    rc = o.channel.recv_exit_status()
    return rc, o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def main():
    shell_guard.assert_ok(expect_version=VER)
    for rel, needle, label in MARKERS:
        raw = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in raw:
            raise SystemExit(f"MARKER FAIL: {label} — нет «{needle}» в {rel}")
        print(f"  OK marker: {label}")

    files = []
    for rel in CORE:
        p = ROOT / rel
        if not p.is_file():
            raise SystemExit(f"missing: {rel}")
        data = p.read_bytes()
        files.append((rel, data, md5(data)))
        print(f"  pack {rel}  md5={md5(data)[:10]}  {len(data)}b")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for rel, data, _h in files:
            info = tarfile.TarInfo(name=rel)
            info.size = len(data)
            info.mtime = time.time()
            tar.addfile(info, io.BytesIO(data))
    payload = buf.getvalue()

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-d544fix4-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print(out.strip() or err.strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/d544fix4_{STAMP}.tgz"
        with sftp.file(remote_tar, "wb") as f:
            f.write(payload)
        sftp.close()

        rc, out, err = run(ssh, f"cd {REMOTE} && tar xzf {remote_tar} && rm -f {remote_tar}")
        if rc != 0:
            raise SystemExit(f"extract fail: {err or out}")
        print("  extracted")

        for rel, _data, h in files:
            rc, out, err = run(ssh, f"md5sum {REMOTE}/{rel}")
            remote_h = (out.split() or [""])[0]
            if remote_h != h:
                raise SystemExit(f"MD5 mismatch {rel}: local={h} remote={remote_h}")
            print(f"  OK md5 {rel}")

        # Прод-проверка: парсер на проде разбирает реальный счёт корректно.
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && node tools/refix_invoice_lines.js --ids 513,514,515 --dry-run "
            f"2>&1 | grep -c СХОДИТСЯ")
        if (out or "0").strip() in ("", "0"):
            raise SystemExit("на проде парсер не сходится на реальных счетах")
        print(f"  OK прод: сходится на {(out or '').strip()} реальных счетах")

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 3 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active after restart")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"прод отдаёт не {VER}: {out}")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} V544-fix4")


if __name__ == "__main__":
    main()
