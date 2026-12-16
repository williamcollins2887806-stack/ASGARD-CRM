#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1026: объект нужен только проектным расходам.

Заказчик 06.12.2026: «Видимо Баг какой то у системы. она просит работу даже для
офисных расходов… проверь пожалуйста чтобы склад / прочее и офис не просили
привязать и указать работу… и проверь весь список из конвеера, что он просит».

Найдено ТРИ причины ложного «не указан объект» + шум в конвейере:

 1) doc-registry-upsert.js — при оплате карточка НЕ получала вид расхода:
    spend_kind брался DEFAULT 'work'. Офисные #2132 и #2372 стали «проектными»,
    реестр требовал объект, крон слал письмо по канцтоварам.
 2) no-object-reminder-cron.js — рассылка брала ЛЮБУЮ строку без work_id, не
    глядя на вид расхода. Теперь только spend_kind='work' и без purpose_*.
 3) Метки no_work/no_work_for_expense не снимались (24 карточки, где объект УЖЕ
    есть). Плюс пересчёт данных: tools/recalc_no_work_marks.js.

Конвейер (tools/pipeline_check.js) перестаёт считать нормой-дефектом:
  • счета без рамочного договора (94 шт, contract_mode=none/once/general) —
    теперь справочная строка, FAIL только при contract_mode='linked' без ссылки;
  • черновики без документа реестра (12 из 17) — строка создаётся при
    согласовании, у черновика её законно нет;
  • пустой ответственный — уведомления идут через COALESCE(owner, pm, автор);
  • «без объекта» учитывает вид расхода из самой заявки.

Запуск: python tools/deploy_no_work_scope_20_28_1026.py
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
VER = "20.28.1026"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/doc-registry-upsert.js",
    "src/services/no-object-reminder-cron.js",
    "src/services/payment-mail.js",
    "tools/pipeline_check.js",
    "tools/recalc_no_work_marks.js",
    "tools/fix_spend_kind_mismatch.js",
    "tests/no-work-only-for-work.test.js",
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
    ("src/services/doc-registry-upsert.js", "spend_kind:", "upsert: вид расхода переносится"),
    ("src/services/no-object-reminder-cron.js", "d.spend_kind,'work'", "крон: только work"),
    ("tools/pipeline_check.js", "linkedNoRef", "конвейер: договор только при linked"),
    ("tools/pipeline_check.js", "счета без рамочного договора (норма", "конвейер: норма не FAIL"),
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
    print(f"=== DEPLOY {VER} (объект только проектным расходам) ===")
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
        snap = f"/root/snapshots/asgard-crm-pre-nowork-{STAMP}"
        run(ssh, f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE) + " 2>/dev/null")
        print("  snapshot:", snap)

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/nowork_{STAMP}.tgz"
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

        # Конвейер на проде: список «без объекта» должен схлопнуться до реальных работ.
        rc, out, err = run(ssh, f"cd {REMOTE} && node tools/pipeline_check.js 2>&1 | tail -22", timeout=180)
        print((out or err).strip())
        if "FAIL:" not in (out or ""):
            raise SystemExit("конвейер не отработал на проде")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} nowork-scope")


if __name__ == "__main__":
    main()
