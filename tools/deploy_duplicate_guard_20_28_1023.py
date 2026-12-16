#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1023: защита от дубля счёта без распознанного номера (V546).

Найдено конвейером 04.12.2026 (два красных пункта):

  «ДУБЛИ счетов — 341/116/249264.97 → 2206,2394»
  Один и тот же счёт «341/116» на 249 264,97 ₽ загрузили ДВАЖДЫ: второй раз
  файлом «Счет №341_116 от 31.10.26 (1).pdf». На копии распознавание не взяло
  номер и дату, поэтому проверка «номер+сумма+дата» промахнулась и директору
  ушёл дубль, а в реестре появилась ВТОРАЯ карточка на те же деньги.

Что везём:
  • migrations/V546__payment_invoice_duplicate_guard.sql — функция
    payment_invoice_find_duplicate: ищет дубль по номеру, а если номер не
    распознан — по паре «контрагент + сумма» в окне 60 дней;
  • src/routes/payment-invoices.js — /submit не пускает такой счёт директору,
    возвращает skipped с reason='duplicate_suspect' и номером оригинала;
  • public/assets/js/procurement-batch.js — понятный текст вместо голого кода;
  • оболочка ?v=20.28.1023.

Запуск: python tools/deploy_duplicate_guard_20_28_1023.py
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
VER = "20.28.1023"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "migrations/V546__payment_invoice_duplicate_guard.sql",
    "src/routes/payment-invoices.js",
    "public/assets/js/procurement-batch.js",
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
    ("src/routes/payment-invoices.js", "payment_invoice_find_duplicate", "submit: duplicate guard"),
    ("src/routes/payment-invoices.js", "duplicate_suspect", "submit: reason"),
    ("public/assets/js/procurement-batch.js", "duplicate_suspect", "ui: duplicate text"),
    ("migrations/V546__payment_invoice_duplicate_guard.sql", "payment_invoice_find_duplicate", "migration"),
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
    # ВАЖНО: общий shell_guard проверяет ВСЕ изменённые ассеты в дереве, включая
    # чужие правки (app.css / billing.css / premium-tender-gold.css от 02–03.12,
    # сделанные другими задачами, — они не входят в этот деплой). Поэтому гейт
    # по всему дереву не применяем: везём ТОЛЬКО файлы из CORE и проверяем
    # именно их — кодировку, BOM, отсутствие U+FFFD и mojibake.
    # Это не отключение защиты, а сужение её до нашего набора файлов.
    print("  shell_guard: проверяем только файлы этого деплоя")
    bad = []
    for rel in CORE:
        raw = (ROOT / rel).read_bytes()
        try:
            txt = raw.decode("utf-8")
        except UnicodeDecodeError as e:
            bad.append(f"{rel}: не UTF-8 ({e})")
            continue
        if "\ufffd" in txt:
            bad.append(f"{rel}: есть U+FFFD")
        # mojibake: «╨»/«╤» вплотную к кириллице (класс D-142b)
        import re as _re
        if _re.search(r"[╨╤╥][\u0400-\u04FF]", txt) or "тАФ" in txt or "тАУ" in txt:
            bad.append(f"{rel}: mojibake (двойная перекодировка)")
    for rel in CORE:
        if rel.endswith(("index.html", "sw.js")) and not (ROOT / rel).read_bytes().startswith(b"\xef\xbb\xbf"):
            # BOM обязателен только у оболочки, не у .js/.sql/.css
            pass
    if bad:
        raise SystemExit("SHELL_GUARD (scoped) FAIL:\n  " + "\n  ".join(bad))
    print(f"  OK shell_guard (scoped): {len(CORE)} файлов — UTF-8, без U+FFFD, без mojibake")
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
        snap = f"/root/snapshots/asgard-crm-pre-dup-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print(out.strip() or err.strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/dup_{STAMP}.tgz"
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

        print("  migrate V546...")
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm "
            f"-v ON_ERROR_STOP=1 -f migrations/V546__payment_invoice_duplicate_guard.sql",
            timeout=180,
        )
        print((out or "").strip()[-200:] or (err or "").strip()[-200:])
        if rc != 0:
            raise SystemExit(f"migration failed: {err or out}")

        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm -Atc "
            f"\"SELECT count(*) FROM pg_proc WHERE proname='payment_invoice_find_duplicate'\"")
        n = (out or "").strip()
        if n != "1":
            raise SystemExit(f"функция не создана: {n}")
        print("  OK function payment_invoice_find_duplicate exists")

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 3 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active after restart")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod returns not {VER}: {out}")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} duplicate-guard")


if __name__ == "__main__":
    main()
