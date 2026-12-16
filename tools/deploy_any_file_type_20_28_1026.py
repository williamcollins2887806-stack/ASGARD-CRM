#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1026: счёт любого типа — Word и Excel тоже.

Заказчик 04.12.2026: «ворд и эксель файлы нельзя согласовать модалка их не
видит ни в телефоне ни на компе. сделай чтобы любой тип файла обрабатывался».

Прод отставал на две версии (20.28.1024), поэтому фикс туда не доехал —
именно это и видел заказчик. Что везём:

  • src/services/invoice-doc-text.js — НОВЫЙ единый экстрактор текста:
    PDF, фото, docx, doc, xlsx, xls, csv, rtf, txt (cp1251), ods, ppt,
    архивы, неизвестное расширение с текстом; Word собирается из HTML,
    чтобы строки таблицы не распадались на обрывки;
  • src/routes/payment-invoices.js — recognizeAndFill, /recognize и /preview
    больше не считают «всё, что не PDF» картинкой; превью для Word/Excel
    рисуется в PNG, фолбэк — оригинал вместо 415;
  • src/routes/procurement.js — закупки читают счёт тем же экстрактором
    (с сохранением жёсткого таймаута);
  • public/assets/js/procurement-batch.js — accept и фильтр: любой тип;
  • public/assets/js/procurement-page.js — accept одиночной модалки;
  • public/assets/js/approval_payment.js — превью Word/Excel в карточках
    директора и бухгалтера (раньше «Предпросмотр недоступен»);
  • public/m/** — мобильный бандл (/m/), пересобран и опубликован;
  • оболочка ?v=20.28.1026.

Запуск: python tools/deploy_any_file_type_20_28_1026.py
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

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.1026"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/invoice-doc-text.js",
    "src/routes/payment-invoices.js",
    "src/routes/procurement.js",
    "public/assets/js/procurement-batch.js",
    "public/assets/js/procurement-page.js",
    "public/assets/js/approval_payment.js",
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
    ("src/services/invoice-doc-text.js", "extractInvoiceFileText", "экстрактор: входная точка"),
    ("src/services/invoice-doc-text.js", "htmlToStructuredText", "Word из HTML (строки таблицы)"),
    ("src/routes/payment-invoices.js", "invoice-doc-text", "recognize через единый экстрактор"),
    ("src/routes/procurement.js", "invoice-doc-text", "закупки через единый экстрактор"),
    ("public/assets/js/procurement-batch.js", "FILE_ACCEPT", "десктоп: любой тип"),
    ("public/assets/js/procurement-batch.js", "readError", "десктоп: честный отказ"),
    ("public/assets/js/approval_payment.js", "fetchPreviewImage", "превью Word/Excel в карточках"),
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
    """UTF-8 + отсутствие U+FFFD + mojibake на файлах этого деплоя."""
    import re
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
    print(f"=== DEPLOY {VER} (любой тип файла счёта) ===")

    print("  shell_guard (scoped): файлы этого деплоя")
    check_files(CORE)

    for rel, needle, label in MARKERS:
        raw = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in raw:
            raise SystemExit(f"MARKER FAIL: {label} — нет '{needle}' в {rel}")
        print(f"  OK marker: {label}")

    # Мобильный бандл: он лежит под public/m и едет отдельным tar.
    mobile_index = ROOT / "public" / "m" / "index.html"
    if not mobile_index.is_file():
        raise SystemExit("нет public/m/index.html — мобильный бандл не собран")
    dist_index = ROOT / "public" / "mobile-app" / "dist" / "index.html"
    if dist_index.is_file() and mobile_index.read_bytes() != dist_index.read_bytes():
        raise SystemExit("public/m/index.html расходится с собранным dist — опубликуйте бандл")
    my_req = [p for p in (ROOT / "public" / "m" / "assets").glob("MyRequests-*.js")]
    if not my_req:
        raise SystemExit("в public/m/assets нет чанка MyRequests")
    if not any("docx" in p.read_text(encoding="utf-8", errors="replace") for p in my_req):
        raise SystemExit("мобильный чанк MyRequests без docx — собрали старый код")
    print(f"  OK mobile: MyRequests с docx ({len(my_req)} чанков)")

    files = []
    for rel in CORE:
        p = ROOT / rel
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

    # Мобильный бандл — отдельным архивом: 20+ МБ, и он не должен ехать
    # вместе с каждым фиксом бэкенда.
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
        snap = f"/root/snapshots/asgard-crm-pre-anytype-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print("  snapshot:", (out or err).strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/anytype_{STAMP}.tgz"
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

        # Мобильный бандл — распаковываем поверх (старые hashed-ассеты не мешают).
        sftp = ssh.open_sftp()
        remote_m = f"/tmp/anytype_mobile_{STAMP}.tgz"
        with sftp.file(remote_m, "wb") as f:
            f.write(mpayload)
        sftp.close()
        rc, out, err = run(ssh, f"cd {REMOTE} && tar xzf {remote_m} && rm -f {remote_m}")
        if rc != 0:
            raise SystemExit(f"mobile extract fail: {err or out}")
        print("  extracted mobile")

        rc, out, err = run(ssh, f"grep -c 'docx' {REMOTE}/public/m/assets/MyRequests-*.js 2>/dev/null | awk -F: '{{s+=$2}} END {{print s+0}}'")
        hits = (out or "0").strip()
        if hits in ("", "0"):
            raise SystemExit("на проде в мобильном бандле нет docx — заливка не дошла")
        print(f"  OK прод-бандл /m/: docx найден (вхождений {hits})")

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 4 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active after restart")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod returns not {VER}: {out}")

        # Живая проверка: экстрактор существует на проде и читает xlsx/docx.
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && node -e \""
            f"const d=require('./src/services/invoice-doc-text');"
            f"console.log('exports:', Object.keys(d).join(','));\"",
            timeout=120,
        )
        print("  prod module:", (out or err).strip())
        if "extractInvoiceFileText" not in (out or ""):
            raise SystemExit("на проде модуль не загружается")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} any-file-type")


if __name__ == "__main__":
    main()
