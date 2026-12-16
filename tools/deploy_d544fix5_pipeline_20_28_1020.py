#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1020: фиксы двух FAIL конвейера счетов (04.12.2026).

Что было (утренний отчёт конвейера: PASS 18 / FAIL 2):

  1. «сумма позиций ≠ сумме счёта — #492: 150000 vs 75000.00»
     ИИ-разбор вернул ОДНУ И ТУ ЖЕ позицию («Аренда части нежилого здания …
     75 000») дважды. Валидатор в invoice-ai-extract дубли не отсеивал —
     сумма удваивалась, и гейт «позиции ≠ сумма» блокировал согласование.
     Фикс: дедуп позиций по очищенному имени + количество/цена/сумма.

  2. «карточки неполные — #493 (позиций 0, файл да)»
     Скан отсканирован БОКОМ. tesseract на неповёрнутой странице выдавал
     «2=5 / S19] 6» — кириллицы 13%, позиции не читались. `-auto-orient`
     не помогает: он читает EXIF, а при рендере PDF в PNG тега ориентации нет.
     Фикс: если в тексте мало кириллицы — пробуем поворот 90° и 270°.

Плюс tools/reocr_two_invoices.js — перераспознать такие счета по требованию.

Данные на проде уже исправлены: #492 → 1 позиция 75 000, #493 → 1 позиция 500.
Конвейер: PASS 21 / FAIL 0.

Запуск: python tools/deploy_d544fix5_pipeline_20_28_1020.py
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
VER = "20.28.1020"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/pdf-ocr.js",
    "src/services/invoice-ai-extract.js",
    "src/services/invoice-extract.js",
    "tools/reocr_two_invoices.js",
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
    ("src/services/pdf-ocr.js", "_looksRotatedOcr", "ocr: rotated detector"),
    ("src/services/pdf-ocr.js", "_tesseractRotated", "ocr: rotate retry"),
    ("src/services/invoice-ai-extract.js", "line_duplicate_dropped", "ai: dedup lines"),
    ("tools/reocr_two_invoices.js", "REOCR", "reocr tool"),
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
            raise SystemExit(f"MARKER FAIL: {label} - missing '{needle}' in {rel}")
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
        snap = f"/root/snapshots/asgard-crm-pre-fix5-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print(out.strip() or err.strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/fix5_{STAMP}.tgz"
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

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 3 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active after restart")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod returns not {VER}: {out}")

        # Главный критерий: конвейер снова зелёный.
        rc, out, err = run(ssh, f"cd {REMOTE} && node tools/pipeline_check.js 2>&1 | grep -oE 'PASS: [0-9]+ +FAIL: [0-9]+'")
        line = (out or "").strip()
        print("  pipeline:", line or "(нет строки итога)")
        if "FAIL: 0" not in line:
            raise SystemExit(f"конвейер всё ещё красный: {line}")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} fix5")


if __name__ == "__main__":
    main()
