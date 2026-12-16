#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Hotfix: утренний дайджест рисовал заглушку «Тендер» вместо названий.

При закрытии анализа SELECT тендера не брал customer_name/tender_title —
в очередь уходил title=null. Выкат только 3 бэкенд-файла, оболочку не трогаем.
"""
from __future__ import annotations

import hashlib
import io
import sys
import tarfile
import tempfile
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
REMOTE = "/var/www/asgard-crm"
HOST = "92.242.61.184"

FILES = [
    "src/routes/pm-duty.js",
    "src/services/tender-digest.js",
    "src/services/tender-digest-runner.js",
]

MARKERS = {
    "src/routes/pm-duty.js": "customer_name, tender_title, docs_deadline, registry_no",
    "src/services/tender-digest-runner.js": "async function enrichEvents",
    "src/services/tender-digest.js": "payload.tender_no",
}


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def connect():
    key = None
    for L in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if L is None:
            continue
        try:
            key = L.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    if key is None:
        raise SystemExit("нет SSH-ключа asgard_crm_deploy")
    s = paramiko.SSHClient()
    s.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    s.connect(HOST, username="root", pkey=key, timeout=30, banner_timeout=30, auth_timeout=30)
    return s


def run(ssh, cmd, t=180):
    _, o, e = ssh.exec_command(cmd, timeout=t)
    return o.channel.recv_exit_status(), o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def main() -> int:
    blobs = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        b = p.read_bytes()
        if b"\xff\xfd" in b or "\ufffd" in b.decode("utf-8", "replace"):
            raise SystemExit(f"U+FFFD в {rel}")
        text = b.decode("utf-8")
        marker = MARKERS[rel]
        if marker not in text:
            raise SystemExit(f"нет маркера фикса в {rel}: {marker!r}")
        blobs[rel] = b
        print(f"local OK  {rel}  sha={sha(b)[:12]}")

    ssh = connect()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-crm-pre-deploy-digest-{stamp}.tar.gz"
    rc, o, e = run(ssh, f"mkdir -p /root/snapshots && cd {REMOTE} && tar czf {snap} " + " ".join(FILES))
    print(f"snapshot rc={rc} → {snap}")
    if rc != 0:
        print(e)
        raise SystemExit("snapshot не удался")

    td = tempfile.mkdtemp()
    tp = Path(td) / "digest-title-fix.tar.gz"
    with tarfile.open(tp, "w:gz") as tf:
        for rel, b in blobs.items():
            i = tarfile.TarInfo(rel)
            i.size = len(b)
            i.mtime = int(datetime.now().timestamp())
            tf.addfile(i, io.BytesIO(b))
    sf = ssh.open_sftp()
    sf.put(str(tp), "/tmp/digest-title-fix.tar.gz")
    sf.close()
    print("scp: ok")

    rc, o, e = run(ssh, f"cd {REMOTE} && tar xzf /tmp/digest-title-fix.tar.gz && echo EXTRACT_OK")
    if "EXTRACT_OK" not in o:
        print(o, e)
        raise SystemExit("распаковка не удалась")

    checks = " && ".join(f"node --check {rel}" for rel in FILES)
    rc, o, e = run(ssh, f"cd {REMOTE} && {checks} && echo SYNTAX_OK")
    if "SYNTAX_OK" not in o:
        print(o, e)
        raise SystemExit("синтаксис битый — рестарт не делаю")

    rc, o, e = run(
        ssh,
        "systemctl restart asgard-crm && sleep 5 && systemctl is-active asgard-crm"
    )
    active = o.strip().splitlines()[-1] if o.strip() else ""
    print(f"restart: {active}")
    if active != "active":
        raise SystemExit("сервис не active")

    health_ok = False
    for i in range(1, 8):
        rc, o, e = run(
            ssh,
            "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true"
        )
        code = (o or "").strip()
        print(f"health try {i}: {code}")
        if code == "200":
            health_ok = True
            break
        run(ssh, "sleep 2")

    if not health_ok:
        raise SystemExit("health не 200")

    bad = 0
    for rel, b in blobs.items():
        rc, o, e = run(ssh, f"sha256sum {REMOTE}/{rel} | cut -d' ' -f1")
        ok = o.strip() == sha(b)
        if not ok:
            bad += 1
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}")

    # Маркеры на проде текстом
    rc, o, e = run(
        ssh,
        f"grep -n 'enrichEvents\\|customer_name, tender_title, docs_deadline' "
        f"{REMOTE}/src/services/tender-digest-runner.js "
        f"{REMOTE}/src/routes/pm-duty.js | head -20"
    )
    print("markers:\n" + o)

    rc, o, e = run(
        ssh,
        "journalctl -u asgard-crm --since '2 min ago' --no-pager | "
        "grep -iE 'DatabaseError|uncaught|Error:' | tail -15"
    )
    if o.strip():
        print("journal warnings:\n" + o.strip())
    else:
        print("journal: свежих DatabaseError/uncaught нет")

    ssh.close()
    print("\n" + ("ИТОГ: OK" if bad == 0 else f"ИТОГ: FAIL sha {bad}"))
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
