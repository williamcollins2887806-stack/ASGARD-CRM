#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""20.28.785: крон «не указан объект» — адресат = ОТВЕТСТВЕННЫЙ, не автор.

ДЕФЕКТ (заказчик 22.11.2026): «Гужва → Андросову, это Тумаева. Тумаева
ответственный». Крон брал created_by; у счёта 2282 автор — «Администратор
системы» (запись создана скриптом), а doc_owner_id = Тумаева.
Исправлено на COALESCE(doc_owner_id, pm_id, created_by) — как в reminder-cron.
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
EXPECT_VERSION = "20.28.785"
HOST = "92.242.61.184"

FILES = [
    "src/services/no-object-reminder-cron.js",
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

    svc = blobs["src/services/no-object-reminder-cron.js"].decode("utf-8")
    if "COALESCE(d.doc_owner_id, d.pm_id, d.created_by) AS recipient_id" not in svc:
        raise SystemExit("в кроне нет фикса адресата — не везём")
    print("фикс адресата есть")

    ssh = connect()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-crm-pre-deploy-{stamp}.tar.gz"
    rc, o, e = run(ssh, f"mkdir -p /root/snapshots && cd {REMOTE} && tar czf {snap} " + " ".join(FILES))
    print(f"snapshot rc={rc}")

    td = tempfile.mkdtemp(); tp = Path(td) / "fix785.tar.gz"
    with tarfile.open(tp, "w:gz") as tf:
        for rel, b in blobs.items():
            i = tarfile.TarInfo(rel); i.size = len(b); i.mtime = int(datetime.now().timestamp())
            tf.addfile(i, io.BytesIO(b))
    sf = ssh.open_sftp(); sf.put(str(tp), "/tmp/fix785.tar.gz"); sf.close()
    print("scp: ok")

    rc, o, e = run(ssh, f"cd {REMOTE} && tar xzf /tmp/fix785.tar.gz && echo OK")
    if "OK" not in o: raise SystemExit("распаковка не удалась")

    rc, o, e = run(ssh, f"cd {REMOTE} && node --check src/services/no-object-reminder-cron.js && echo SYNTAX_OK")
    if "SYNTAX_OK" not in o: raise SystemExit("синтаксис битый — не рестартую")

    rc, o, e = run(ssh, "systemctl restart asgard-crm && sleep 4 && systemctl is-active asgard-crm")
    print(f"restart: {o.strip()}")
    if o.strip() != "active": raise SystemExit("сервис не поднялся")

    bad = 0
    for rel, b in blobs.items():
        rc, o, e = run(ssh, f"sha256sum {REMOTE}/{rel} | cut -d' ' -f1")
        ok = o.strip() == sha(b)
        if not ok: bad += 1
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}")

    rc, o, e = run(ssh, "journalctl -u asgard-crm --since '1 min ago' --no-pager | grep -i NoObjectCron | tail -2")
    print(f"лог: {o.strip()}")
    ssh.close()
    print("\n" + ("ИТОГ: OK" if bad == 0 else f"ИТОГ: FAIL {bad}"))
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
