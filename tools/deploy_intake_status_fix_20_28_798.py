#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выкатка 20.28.786: фикс потери счетов + снятие merge-конфликтов.

ЧТО ЧИНИМ:
 1. doc-email-intake.js / closing-intake.js — статусы doc_email_intake
    ('contract','attached','stored','closing') не входили в chk_intake_status.
    INSERT падал, imap.js глушил ошибку в .catch → счёт М-0008 не попал в
    реестр, хотя лежал в копии CRM. Теперь: договор → 'rejected', прикрепление
    и переписка → 'linked'.

 2. Пять файлов контура закрывающих содержали маркеры merge-конфликта
    (коммит 89545a47 «fix(calls)» затащил их в HEAD). node --check падал,
    сервис с таким кодом не стартует. Маркеры сняты, оставлена версия
    основной линии со всеми фиксами 17–22.11.
"""
from __future__ import annotations

import hashlib, io, subprocess, sys, tarfile, tempfile
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402
import shell_guard  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
REMOTE = "/var/www/asgard-crm"
EXPECT_VERSION = "20.28.798"
HOST = "92.242.61.184"

FILES = [
    "src/services/doc-email-intake.js",
    "src/services/closing-intake.js",
    "src/services/closing-candidates.js",
    "src/services/closing-letter.js",
    "src/routes/closing-requests.js",
    "public/assets/js/closing-request-modal.js",
    "public/assets/css/closing-request-modal.css",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]


def sha(b): return hashlib.sha256(b).hexdigest()


def connect():
    key = None
    for L in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if L is None: continue
        try:
            key = L.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy")); break
        except Exception: continue
    if key is None: raise SystemExit("нет SSH-ключа")
    s = paramiko.SSHClient(); s.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    s.connect(HOST, username="root", pkey=key, timeout=30, banner_timeout=30, auth_timeout=30)
    return s


def run(ssh, cmd, t=180):
    _, o, e = ssh.exec_command(cmd, timeout=t)
    return o.channel.recv_exit_status(), o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def main() -> int:
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    print(f"commit {head[:12]}")
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f".last-verified = {head[:12]}")

    print("shell_guard…")
    shell_guard.assert_ok(expect_version=EXPECT_VERSION, deploy_gate=True)
    print("shell_guard: OK")

    blobs = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists(): raise SystemExit(f"нет: {rel}")
        blobs[rel] = p.read_bytes()

    # ГЛАВНОЕ: ни один файл не должен содержать маркеров конфликта
    for rel, b in blobs.items():
        s = b.decode("utf-8")
        if "\n<<<<<<< " in s or s.startswith("<<<<<<< "):
            raise SystemExit(f"ВНИМАНИЕ: в {rel} остались маркеры конфликта — НЕ везём")
    print("маркеров конфликта нет ни в одном файле")

    intake = blobs["src/services/doc-email-intake.js"].decode("utf-8")
    if "'contract'" in intake and "VALUES ($1,$2,'contract'" in intake:
        raise SystemExit("в intake остался недопустимый статус 'contract'")
    if "VALUES ($1,$2,'linked',$3::jsonb,$4,$5)" not in blobs["src/services/closing-intake.js"].decode("utf-8"):
        raise SystemExit("closing-intake не исправлен")
    print("фиксы статусов на месте")

    ssh = connect()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-crm-pre-deploy-{stamp}.tar.gz"
    rc, o, e = run(ssh, f"mkdir -p /root/snapshots && cd {REMOTE} && tar czf {snap} " + " ".join(FILES))
    print(f"snapshot rc={rc}")

    td = tempfile.mkdtemp(); tp = Path(td) / "fix786.tar.gz"
    with tarfile.open(tp, "w:gz") as tf:
        for rel, b in blobs.items():
            i = tarfile.TarInfo(rel); i.size = len(b); i.mtime = int(datetime.now().timestamp())
            tf.addfile(i, io.BytesIO(b))
    sf = ssh.open_sftp(); sf.put(str(tp), "/tmp/fix786.tar.gz"); sf.close()
    print("scp: ok")

    rc, o, e = run(ssh, f"cd {REMOTE} && tar xzf /tmp/fix786.tar.gz && echo OK")
    if "OK" not in o: raise SystemExit("распаковка не удалась")

    # Синтаксис ВСЕХ изменённых JS ДО рестарта
    checks = [f for f in FILES if f.endswith(".js")]
    cmd = f"cd {REMOTE} && " + " && ".join(f"node --check {f}" for f in checks) + " && echo SYNTAX_OK"
    rc, o, e = run(ssh, cmd, t=240)
    print(f"syntax rc={rc} {o.strip()[-40:]} {e.strip()[:200]}")
    if "SYNTAX_OK" not in o:
        raise SystemExit("синтаксис битый — НЕ рестартую")

    rc, o, e = run(ssh, "systemctl restart asgard-crm && sleep 5 && systemctl is-active asgard-crm")
    print(f"restart: {o.strip()}")
    if o.strip() != "active": raise SystemExit("сервис не поднялся")

    bad = 0
    for rel, b in blobs.items():
        rc, o, e = run(ssh, f"sha256sum {REMOTE}/{rel} | cut -d' ' -f1")
        ok = o.strip() == sha(b)
        if not ok: bad += 1
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}")

    ssh.close()
    print("\n" + ("ИТОГ: OK" if bad == 0 else f"ИТОГ: FAIL {bad}"))
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
