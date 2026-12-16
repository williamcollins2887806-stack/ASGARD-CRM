#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1022: перенос ВСЕХ полей заявки в реестр (жалоба Виктории).

Что было: «заполняю заявку на согласование счёта, а в реестр документов
переносится не всё, как будто доставка не переносится».

Найдено ТРИ дефекта, все реальные:

  1. ГЛАВНЫЙ. В `doc_registry` НЕ БЫЛО колонки `delivery_payer_source`
     (V483 добавила её только в payment_invoices). Перенос доставки падал
     на INSERT с ошибкой 42703 в тихом catch — доставка не переносилась
     НИКОГДА при создании карточки. Миграция V545 добавляет колонку.

  2. `delivery_payer` и `delivery_payer_note` переносились ТОЛЬКО в ветке
     «строка реестра уже существует» (applyInvoiceFields), а в INSERT их
     не было. На обычном пути «заполнил → отправил → согласовали → создалась
     карточка» доставка терялась, даже если бы колонка была.

  3. `counterparty_name` и `delivery_payer_source` не обновлялись в
     существующей строке — у счетов, заведённых из почты, имя контрагента
     и источник доставки оставались старыми.

Что везём:
  • migrations/V545__doc_registry_delivery_source.sql (+ _down);
  • src/services/payment-mail.js — INSERT: доставка (3 поля); UPDATE: имя
    контрагента и источник доставки;
  • оболочка ?v=20.28.1022.

Проверка (tests/invoice-field-parity.test.js): 34/34 — каждое поле заявки
есть в ОБОИХ блоках (INSERT и UPDATE).
Сквозная (tests/invoice-fields-to-registry.test.js): 23/23 — заявка со всеми
полями → отправка → согласование → все поля в doc_registry.

Запуск: python tools/deploy_fields_20_28_1022.py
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
VER = "20.28.1022"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "migrations/V545__doc_registry_delivery_source.sql",
    "src/services/payment-mail.js",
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
    ("src/services/payment-mail.js", "delivery_payer, delivery_payer_note, delivery_payer_source)", "insert: delivery"),
    ("src/services/payment-mail.js", "$39, $40, $41)", "insert: delivery params"),
    ("src/services/payment-mail.js", "counterparty_name = CASE", "update: counterparty"),
    ("migrations/V545__doc_registry_delivery_source.sql", "delivery_payer_source", "migration V545"),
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
        snap = f"/root/snapshots/asgard-crm-pre-fields-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print(out.strip() or err.strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/fields_{STAMP}.tgz"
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

        print("  migrate V545...")
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm "
            f"-v ON_ERROR_STOP=1 -f migrations/V545__doc_registry_delivery_source.sql",
            timeout=180,
        )
        print((out or "").strip()[-300:] or (err or "").strip()[-300:])
        if rc != 0:
            raise SystemExit(f"migration failed: {err or out}")

        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm -Atc "
            f"\"SELECT count(*) FROM information_schema.columns WHERE table_name='doc_registry' "
            f"AND column_name='delivery_payer_source'\"")
        n = (out or "").strip()
        if n != "1":
            raise SystemExit(f"колонка delivery_payer_source не появилась: {n}")
        print("  OK column delivery_payer_source exists")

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

    print(f"DEPLOY OK {VER} fields")


if __name__ == "__main__":
    main()
