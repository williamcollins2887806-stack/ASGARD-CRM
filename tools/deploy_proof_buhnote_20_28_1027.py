#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1027: платёжка видна инициатору/директору + записка бухгалтерии.

Заказчик 04.12.2026:
  «1) ни инициатор ни директор не видят платёжки. бухгалтер прикрепляет
      платёжки и инициатор должен видеть их в карточке счёта в реестре
      документов + в заявке на согласование когда бухгалтер оплатил.
   2) нужно чтобы инициатор мог написать комментарий бухгалтеру как директору…
      бухгалтер когда откроет карточку увидит баннер комментарий».

Что везём:
  • migrations/V547__payment_invoice_initiator_buh_note.sql — 5 колонок канала
    «инициатор → бухгалтерия» + частичный индекс непрочитанных;
  • src/routes/payment-invoices.js — /pp-file (платёжка для инициатора, директора,
    бухгалтерии; чужой PM получает 403), /buh-note, /buh-note/read,
    /buh-note/reply; путь платёжки больше не отбрасывается из-за русского имени;
  • src/services/my-invoices.js — платёжка и записка в «Моих заявках»;
  • src/routes/doc-registry.js — платёжка и записка в строке/карточке реестра;
  • src/services/payment-mail.js + src/services/doc-registry-upsert.js — связывание
    строки реестра ТОЛЬКО при совпадении реквизитов (иначе в реестре чужой счёт);
  • public/assets/js/{procurement-page,approval_payment,doc-hub}.js + 2 CSS —
    блоки оплаты, баннер записки, ответ бухгалтерии;
  • public/m/** — мобильный бандл (MyRequests, Approvals);
  • оболочка ?v=20.28.1027.

Запуск: python tools/deploy_proof_buhnote_20_28_1027.py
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
VER = "20.28.1027"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

MIGRATION = "migrations/V547__payment_invoice_initiator_buh_note.sql"

CORE = [
    MIGRATION,
    "src/routes/payment-invoices.js",
    "src/routes/doc-registry.js",
    "src/services/my-invoices.js",
    "src/services/payment-mail.js",
    "src/services/doc-registry-upsert.js",
    "public/assets/js/procurement-page.js",
    "public/assets/js/approval_payment.js",
    "public/assets/js/doc-hub.js",
    "public/assets/css/procurement.css",
    "public/assets/css/doc-hub.css",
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
    ("src/routes/payment-invoices.js", "/:id/pp-file", "роут платёжки"),
    ("src/routes/payment-invoices.js", "/:id/buh-note", "роут записки"),
    ("src/routes/payment-invoices.js", "Нет доступа к платёжке", "права на платёжку"),
    ("src/services/my-invoices.js", "has_pp_file", "платёжка в «Моих заявках»"),
    ("src/routes/doc-registry.js", "pp_file_url", "платёжка в реестре"),
    ("src/routes/doc-registry.js", "has_initiator_buh_note", "записка в реестре"),
    ("src/services/payment-mail.js", "sameNumber", "сверка реквизитов при связывании"),
    ("public/assets/js/procurement-page.js", "payProofBlock", "блок оплаты в карточке"),
    ("public/assets/js/procurement-page.js", "payBuhNoteBlock", "записка в карточке"),
    ("public/assets/js/approval_payment.js", "buhInitiatorNote", "баннер бухгалтеру"),
    ("public/assets/js/approval_payment.js", "dirPaymentProof", "платёжка директору"),
    ("public/assets/js/doc-hub.js", "drawerProofBlock", "платёжка в drawer"),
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
        if re.search(r"[╨╤╥][\u0400-\u04FF]", txt) or "тАФ" in txt or "тАУ" in txt:
            bad.append(f"{rel}: mojibake (двойная перекодировка)")
    if bad:
        raise SystemExit("SHELL_GUARD FAIL:\n  " + "\n  ".join(bad))
    print(f"  OK кодировка: {len(paths)} файлов — UTF-8, без U+FFFD, без mojibake")


def main():
    print(f"=== DEPLOY {VER} (платёжка + записка бухгалтерии) ===")

    check_files(CORE)

    for rel, needle, label in MARKERS:
        raw = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in raw:
            raise SystemExit(f"MARKER FAIL: {label} — нет '{needle}' в {rel}")
        print(f"  OK marker: {label}")

    # Мобильный бандл должен содержать новые блоки.
    my_req = list((ROOT / "public" / "m" / "assets").glob("MyRequests-*.js"))
    appr = list((ROOT / "public" / "m" / "assets").glob("Approvals-*.js")) or \
        list((ROOT / "public" / "m" / "assets").glob("director-*.js"))
    blob = "".join(p.read_text(encoding="utf-8", errors="replace") for p in (my_req + appr))
    if "pp_file_url" not in blob:
        raise SystemExit("в мобильном бандле нет pp_file_url — собрали старый код")
    print(f"  OK mobile: платёжка в бандле ({len(my_req) + len(appr)} чанков)")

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

    mbuf = io.BytesIO()
    mroot = ROOT / "public" / "m"
    mn = 0
    with tarfile.open(fileobj=mbuf, mode="w:gz") as tar:
        for p in mroot.rglob("*"):
            if p.is_file() and not p.name.endswith(".bak"):
                arc = "public/m/" + str(p.relative_to(mroot)).replace("\\", "/")
                tar.add(str(p), arcname=arc)
                mn += 1
    mpayload = mbuf.getvalue()
    print(f"  pack mobile: {mn} файлов, {round(len(mpayload)/1048576, 1)} МБ")

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-proof-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print("  snapshot:", (out or err).strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/proof_{STAMP}.tgz"
        with sftp.file(remote_tar, "wb") as f:
            f.write(payload)
        sftp.close()

        rc, out, err = run(ssh, f"cd {REMOTE} && tar xzf {remote_tar} && rm -f {remote_tar}")
        if rc != 0:
            raise SystemExit(f"extract fail: {err or out}")
        print("  extracted backend")

        for rel, _data, h in files:
            rc, out, err = run(ssh, f"md5sum {REMOTE}/{rel}")
            remote_h = (out.split() or [""])[0]
            if remote_h != h:
                raise SystemExit(f"MD5 mismatch {rel}: local={h} remote={remote_h}")
        print(f"  OK md5: {len(files)} файлов совпали")

        # Миграция: идемпотентна (IF NOT EXISTS).
        print("  migrate V547…")
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm "
            f"-v ON_ERROR_STOP=1 -f {MIGRATION}",
            timeout=180,
        )
        if rc != 0:
            raise SystemExit(f"migration failed: {err or out}")
        rc, out, err = run(
            ssh,
            "cd " + REMOTE + " && PGPASSWORD=123456789 psql -U asgard -d asgard_crm -Atc "
            "\"SELECT count(*) FROM information_schema.columns WHERE table_name='payment_invoices' "
            "AND column_name LIKE 'initiator_buh_note%'\"")
        n = (out or "").strip()
        if n != "5":
            raise SystemExit(f"ожидали 5 колонок записки, получили {n}")
        print(f"  OK колонки записки: {n}/5")

        # Мобильный бандл.
        sftp = ssh.open_sftp()
        remote_m = f"/tmp/proof_m_{STAMP}.tgz"
        with sftp.file(remote_m, "wb") as f:
            f.write(mpayload)
        sftp.close()
        rc, out, err = run(ssh, f"cd {REMOTE} && tar xzf {remote_m} && rm -f {remote_m}")
        if rc != 0:
            raise SystemExit(f"mobile extract fail: {err or out}")
        print("  extracted mobile")

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 4 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active after restart")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod returns not {VER}: {out}")

        # Живая проверка: роуты зарегистрированы.
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && node -e \"const s=require('fs').readFileSync('src/routes/payment-invoices.js','utf8');"
            f"console.log('pp-file:', s.includes('/:id/pp-file'), 'buh-note:', s.includes('/:id/buh-note'));\"",
            timeout=120,
        )
        print("  prod routes:", (out or err).strip())
        if "pp-file: true" not in (out or ""):
            raise SystemExit("роут платёжки не на месте")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} proof+buhnote")


if __name__ == "__main__":
    main()
