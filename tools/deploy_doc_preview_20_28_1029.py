#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1029: превью Word/Excel — настоящий документ, а не текст.

Заказчик 05.12.2026: «почему то предпросмотр ворд и эксель файлов сломан.
просто текст показывает а не превью эксель и ворд».

Первая версия (20.28.1027) рендерила ИЗВЛЕЧЁННЫЙ ТЕКСТ в PDF. Работало, но
человек ждал увидеть документ: таблицу с границами, шапку, реквизиты — а получал
поток текста без оформления. Для счёта это плохо: реквизиты сверяют ГЛАЗАМИ.

Теперь сначала настоящая вёрстка: LibreOffice конвертирует документ в PDF,
poppler рисует страницу в PNG. Извлечённый текст остаётся фолбэком (локальный
Windows без LibreOffice, битый файл) — лучше выжимка, чем пустое место.

Что везём:
  • src/services/invoice-doc-text.js — renderDocumentPreviewPng (LibreOffice→PDF→PNG)
    с внятной диагностикой в лог вместо «молча null»;
  • src/routes/payment-invoices.js — /preview сначала пробует настоящий документ,
    заголовок X-Asgard-Preview-Source говорит, что именно отдали;
  • tests/invoice-preview-document.test.js — тест на реальном Excel/Word;
  • оболочка ?v=20.28.1029.

Запуск: python tools/deploy_doc_preview_20_28_1029.py
"""
from __future__ import annotations

import hashlib
import io
import re
import sys
import tarfile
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
VER = "20.28.1029"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/invoice-doc-text.js",
    "src/routes/payment-invoices.js",
    "tests/invoice-preview-document.test.js",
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
    ("src/services/invoice-doc-text.js", "renderDocumentPreviewPng", "рендер документа"),
    ("src/services/invoice-doc-text.js", "'--convert-to', 'pdf'", "конвертация в PDF"),
    ("src/services/invoice-doc-text.js", "soffice failed", "диагностика (не молча null)"),
    ("src/routes/payment-invoices.js", "X-Asgard-Preview-Source", "источник превью в заголовке"),
    ("src/routes/payment-invoices.js", "renderDocumentPreviewPng", "роут пробует документ"),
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


def run(ssh, cmd: str, timeout: int = 300):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    rc = o.channel.recv_exit_status()
    return rc, o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def check_files(paths):
    bad = []
    for rel in paths:
        p = ROOT / rel
        if not p.is_file():
            bad.append(f"{rel}: файла нет")
            continue
        raw = p.read_bytes()
        try:
            txt = raw.decode("utf-8")
        except UnicodeDecodeError as e:
            bad.append(f"{rel}: не UTF-8 ({e})")
            continue
        if "\ufffd" in txt:
            bad.append(f"{rel}: есть U+FFFD")
        if re.search(r"[╨╤╥][\u0400-\u04FF]", txt) or "тАФ" in txt:
            bad.append(f"{rel}: mojibake")
    if bad:
        raise SystemExit("SHELL_GUARD FAIL:\n  " + "\n  ".join(bad))
    print(f"  OK кодировка: {len(paths)} файлов")


def main():
    print(f"=== DEPLOY {VER} (превью Word/Excel — настоящий документ) ===")
    check_files(CORE)

    for rel, needle, label in MARKERS:
        raw = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in raw:
            raise SystemExit(f"MARKER FAIL: {label} — нет '{needle}' в {rel}")
        print(f"  OK marker: {label}")

    files = []
    for rel in CORE:
        data = (ROOT / rel).read_bytes()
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
        snap = f"/root/snapshots/asgard-crm-pre-prevdocs-{STAMP}"
        run(ssh, f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE) + " 2>/dev/null")
        print("  snapshot:", snap)

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/prevdocs_{STAMP}.tgz"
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
        print(f"  OK md5: {len(files)} файлов")

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 5 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod returns not {VER}: {out}")

        # Живая проверка: рендер настоящего Excel на проде.
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && set -a && . ./.env && set +a && node -e \""
            f"const d=require('./src/services/invoice-doc-text.js');"
            f"d.renderDocumentPreviewPng('./uploads/payment-invoices/1796399750177_292706_20261204_132916.xls','a.xls')"
            f".then(r=>console.log('RESULT', r ? r.png.length : 0))\"",
            timeout=180,
        )
        print("  live render:", (out or err).strip()[-200:])
        if "RESULT" not in (out or ""):
            raise SystemExit(f"рендер на проде не отработал: {err or out}")
        size = int((out or "").split("RESULT")[1].strip().split()[0] or 0)
        if size < 5000:
            raise SystemExit(f"превью подозрительно маленькое: {size} байт")
        print(f"  OK живой рендер Excel: {size} байт PNG")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} doc-preview")


if __name__ == "__main__":
    main()
