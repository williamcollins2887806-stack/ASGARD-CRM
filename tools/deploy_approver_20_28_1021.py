#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1021: «видно, кто согласовал счёт» (04.12.2026).

Заказчик: «наклейка согласовано Сторожев А.А. или Кудряшов О.С. или Админ —
чтобы инициатор видел и бухгалтерия видела, в истории и в карточке».

Что было: поле `payment_invoices.dir_approved_by` писалось с самого начала,
но ИМЯ нигде не отдавалось и не показывалось. Инициатор видел безликое
«Согласован» и не знал, кто решил.

Что везём:
  Backend
    • src/services/my-invoices.js — join на согласовавшего: dir_approved_name/role;
    • src/routes/payment-invoices.js — shortPersonName («Сторожев А.А.») и
      готовые поля dir_approved_short / dir_approved_label в decoratePayment;
      имя автора и в /batches/:id (директор + бухгалтерия).
  Frontend (десктоп)
    • public/assets/js/procurement-page.js — плашка «Согласовано · Фамилия И.О. ·
      должность · время» в карточке счёта; подпись автора в строке партии;
    • public/assets/css/procurement.css — стили плашки и подписи.
  Mobile
    • public/mobile-app/src/pages/MyRequests.jsx — автор в Timeline («Согласован ·
      Кудряшов О.С.») и плашка в hero-блоке карточки.
    • бандл /m/ — собирается и заливается отдельно (tools/deploy_mobile_v544.py).

Запуск: python tools/deploy_approver_20_28_1021.py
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
VER = "20.28.1021"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/my-invoices.js",
    "src/routes/payment-invoices.js",
    "public/assets/js/procurement-page.js",
    "public/assets/css/procurement.css",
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
    ("src/services/my-invoices.js", "dir_approved_name", "api: approver name"),
    ("src/routes/payment-invoices.js", "shortPersonName", "api: short name"),
    ("src/routes/payment-invoices.js", "dir_approved_label", "api: ready label"),
    ("public/assets/js/procurement-page.js", "payApproverNote", "ui: card note"),
    ("public/assets/js/procurement-page.js", "approverChip", "ui: batch chip"),
    ("public/assets/css/procurement.css", "proc-approved-note", "css: approver plate"),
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
        snap = f"/root/snapshots/asgard-crm-pre-approver-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print(out.strip() or err.strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/approver_{STAMP}.tgz"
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

        # Реальные согласованные счета должны отдавать автора.
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && node -e \""
            "require('dotenv').config();"
            "const {Client}=require('pg');"
            "(async()=>{"
            "const c=new Client({host:process.env.DB_HOST,port:process.env.DB_PORT,user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME});"
            "await c.connect();"
            "const r=await c.query('SELECT pi.id, u.name FROM payment_invoices pi JOIN users u ON u.id=pi.dir_approved_by WHERE pi.dir_approved_by IS NOT NULL ORDER BY pi.id DESC LIMIT 3');"
            "console.log(r.rows.map(x=>x.id+':'+x.name).join(' | ')||'none');"
            "await c.end();})();\"")
        print("  approved authors on prod:", (out or "").strip())
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} approver")


if __name__ == "__main__":
    main()
