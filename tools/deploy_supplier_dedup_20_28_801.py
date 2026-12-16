#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Деплой фикса дублей контрагентов (20.28.801).

ЧИНИМ:
 1. supplier-resolve.js: normOrgName не снимал ВНУТРЕННИЕ кавычки.
    «ООО "УК "МАГИСТР"» → `ук "магистр`, а «ООО "УК МАГИСТР"» → `ук магистр`.
    Ключи расходились → заводились дубли без ИНН.
 2. catalog-from-invoice.js: ensureSupplier искал только по точному lower(name)
    и создавал карточку без ИНН. Теперь идёт через единый findSupplier.

ДАННЫЕ УЖЕ ПОЧИЩЕНЫ на проде (merge_duplicate_suppliers.js --apply):
  слито 4 дубля с псевдонимами: 528, 530, 536, 540.
  541 «ИП Ларина» оставлена — на ней живая заявка #392 на 15 000 ₽.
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
HOST = "92.242.61.184"

FILES = [
    "src/services/supplier-resolve.js",
    "src/services/catalog-from-invoice.js",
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
    ver = subprocess.check_output(
        ["node", "-e", "const s=require('fs').readFileSync('public/index.html','utf8');console.log((s.match(/ASGARD_SHELL_VERSION\\s*=\\s*.([\\d.]+)/)||[])[1])"],
        cwd=str(ROOT), text=True).strip()
    print(f"версия оболочки: {ver}")

    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f".last-verified = {head[:12]}")

    print("shell_guard…")
    shell_guard.assert_ok(expect_version=ver, deploy_gate=True)
    print("shell_guard: OK")

    blobs = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists(): raise SystemExit(f"нет: {rel}")
        blobs[rel] = p.read_bytes()

    sr = blobs["src/services/supplier-resolve.js"].decode("utf-8")
    if '.replace(/"/g, \'\')' not in sr:
        raise SystemExit("в normOrgName нет фикса кавычек — не везём")
    if "require('./supplier-resolve')" not in blobs["src/services/catalog-from-invoice.js"].decode("utf-8"):
        raise SystemExit("catalog-from-invoice не переведён на findSupplier")
    print("фиксы на месте")

    ssh = connect()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-crm-pre-deploy-{stamp}.tar.gz"
    rc, o, e = run(ssh, f"mkdir -p /root/snapshots && cd {REMOTE} && tar czf {snap} " + " ".join(FILES))
    print(f"snapshot rc={rc}")

    td = tempfile.mkdtemp(); tp = Path(td) / "sup.tar.gz"
    with tarfile.open(tp, "w:gz") as tf:
        for rel, b in blobs.items():
            i = tarfile.TarInfo(rel); i.size = len(b); i.mtime = int(datetime.now().timestamp())
            tf.addfile(i, io.BytesIO(b))
    sf = ssh.open_sftp(); sf.put(str(tp), "/tmp/sup.tar.gz"); sf.close()
    print("scp: ok")

    rc, o, e = run(ssh, f"cd {REMOTE} && tar xzf /tmp/sup.tar.gz && echo OK")
    if "OK" not in o: raise SystemExit("распаковка не удалась")

    rc, o, e = run(ssh, f"cd {REMOTE} && node --check src/services/supplier-resolve.js && node --check src/services/catalog-from-invoice.js && echo SYNTAX_OK")
    if "SYNTAX_OK" not in o: raise SystemExit("синтаксис битый — не рестартую")
    print("синтаксис: OK")

    rc, o, e = run(ssh, "systemctl restart asgard-crm && sleep 4 && systemctl is-active asgard-crm")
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
