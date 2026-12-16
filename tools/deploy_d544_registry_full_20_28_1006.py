#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1006: V544 — полная карточка реестра из модалки согласования.

Что везём (только эта задача, из рабочего дерева):

  Backend
    • migrations/V544__payment_invoice_registry_fields.sql (+ _down)
    • src/services/payment-mail.js          — перенос полей в ensureRegistryDoc/applyInvoiceFields
    • src/routes/payment-invoices.js        — приём полей, гейт /submit, autoWorkExpense, autoOfficeExpense,
                                              каталог после OCR
    • src/services/office-expense-for-doc.js — офисный расход (вынесено из doc-registry.js)
    • src/routes/doc-registry.js            — обёртка сервиса + export calcIncomplete
    • src/services/catalog-from-invoice.js  — без header-карточки для заявок

  Frontend
    • public/assets/js/procurement-batch.js — блоки «Отдел», «Назначение», «Вид оплаты»,
                                              «Закрывающие», ОБС, контакты + блокировка отправки
    • public/assets/css/procurement-batch.css — стили чекбоксов

  Оболочка ?v=20.28.1006 (index/sw + h/ + ting)

Что НЕ везём:
  • мобильный бандл /m/ — собран отдельно (public/mobile-app/dist → public/m);
    проверен `npm run build`, но в этом скрипте не участвует (см. deploy-mobile шаг).

Запуск: python tools/deploy_d544_registry_full_20_28_1006.py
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
VER = "20.28.1006"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "migrations/V544__payment_invoice_registry_fields.sql",
    "src/services/payment-mail.js",
    "src/services/office-expense-for-doc.js",
    "src/services/catalog-from-invoice.js",
    "src/routes/payment-invoices.js",
    "src/routes/doc-registry.js",
    "public/assets/js/procurement-batch.js",
    "public/assets/css/procurement-batch.css",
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
    ("src/services/payment-mail.js", "V544", "mail: V544"),
    ("src/services/payment-mail.js", "original_path_url = COALESCE", "mail: скан"),
    ("src/services/payment-mail.js", "dept_code", "mail: отдел"),
    ("src/routes/payment-invoices.js", "autoOfficeExpense", "routes: офисный расход"),
    ("src/routes/payment-invoices.js", "no_other_comment", "routes: гейт"),
    ("src/services/office-expense-for-doc.js", "ensureOfficeExpenseForDoc", "office svc"),
    ("src/services/catalog-from-invoice.js", "invoiceSource", "catalog: без мусора"),
    ("public/assets/js/procurement-batch.js", "registryGaps", "ui: полнота"),
    ("public/assets/js/procurement-batch.js", 'data-f="dept_code"', "ui: отдел"),
    ("public/assets/css/procurement-batch.css", ".pbm-check-box", "css: чекбоксы"),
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
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    return rc, out, err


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
    print(f"  tar.gz {len(payload)} bytes")

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-d544-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz "
            + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print(out.strip() or err.strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/d544_{STAMP}.tgz"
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

        # Миграция: идемпотентна, поэтому прогоняем ВСЕГДА (IF NOT EXISTS).
        print("  migrate V544…")
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm "
            f"-v ON_ERROR_STOP=1 -f migrations/V544__payment_invoice_registry_fields.sql",
            timeout=180,
        )
        print((out or "").strip()[-500:] or (err or "").strip()[-500:])
        if rc != 0:
            raise SystemExit(f"migration failed: {err or out}")

        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm -Atc "
            f"\"SELECT count(*) FROM information_schema.columns WHERE table_name='payment_invoices' "
            f"AND column_name IN ('dept_code','payment_kind','payment_schedule','receive_channel',"
            f"'contract_mode','contract_label','contract_date','purpose_customer','purpose_asgard',"
            f"'purpose_consumables','counterparty_email','counterparty_phone','initiator_obs_wanted')\"",
        )
        n = (out or "").strip()
        if n != "13":
            raise SystemExit(f"колонок после миграции: {n}, ожидали 13")
        print(f"  OK колонок V544: {n}/13")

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

    print(f"DEPLOY OK {VER} V544")


if __name__ == "__main__":
    main()
