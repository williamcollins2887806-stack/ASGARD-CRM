#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-589 (26.12.2026): печать изображений (cwd/garbage в корне) и
409 у PATCH /api/payment-invoices/:id при сохранении карточки реестра.

Файлы (CRM):
  - src/services/print-service.js   — convert | gs | lp с нейтральным cwd (os.tmpdir),
                                      запасной `-define jpeg:quality=92`, fontPath от __dirname
  - src/services/preview.js         — tiffToPng: запасной `-define jpeg:quality=88`, cwd = temp dir
  - src/services/employee-avatar.js — spawn(convert) с нейтральным cwd
  - src/routes/payment-invoices.js  — canFixIntent: draft/awaiting_dir/pending_payment/rejected/rework
                                      без следов оплаты (hasPaymentFacts / hasInvoiceMoney) и паузы
  - src/routes/doc-registry.js      — payment_intent_editable + payment_intent_locked_reason
  - public/assets/js/doc-hub.js     — поля «Согласовать до»/«Срочный»: disabled, если нельзя;
                                      PATCH заявки только при payment_intent_editable, ошибка тостом
  - оболочка (версия 20.28.1163)    — public/index.html, public/sw.js, public/h/*, public/ting*, oil-asgard

Порядок: маркеры → shell_guard → snapshot → upload → md5 → node --check → restart → health → смоук.

Запуск: python tools/deploy_d589_print_invoices.py --i-acknowledge-write
"""
import hashlib
import sys
import tarfile
import tempfile
import time
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import shell_guard  # noqa: E402
import paramiko

VER = "20.28.1163"
SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/services/print-service.js",
    "src/services/preview.js",
    "src/services/employee-avatar.js",
    "src/routes/payment-invoices.js",
    "src/routes/doc-registry.js",
    "public/assets/js/doc-hub.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/game/oil-asgard/index.html",
    "public/m/game/oil-asgard/index.html",
]

MARKERS = [
    ("src/services/print-service.js", "cwd: opts.cwd || os.tmpdir()",
     "D-589: convert не зависит от cwd"),
    ("src/services/print-service.js", "'-define', 'jpeg:quality=92'",
     "D-589: запасной -define jpeg:quality"),
    ("src/services/preview.js", "cwd: dir",
     "D-589: tiffToPng cwd = temp"),
    ("src/services/employee-avatar.js", "cwd: opts.cwd || os.tmpdir()",
     "D-589: avatar spawn cwd"),
    ("src/routes/payment-invoices.js", "['draft', 'awaiting_dir', 'pending_payment', 'rejected', 'rework']",
     "D-589: canFixIntent статусы"),
    ("src/routes/payment-invoices.js", "!(await hasInvoiceMoney(db, pay))",
     "D-589: canFixIntent без частичных платежей"),
    ("src/routes/doc-registry.js", "out.payment_intent_editable =",
     "D-589: payment_intent_editable"),
    ("public/assets/js/doc-hub.js", "row.payment_invoice_id && row.payment_intent_editable !== false",
     "D-589: doc-hub PATCH только по праву"),
    ("public/index.html", "20.28.1163", "D-589: shell 1163"),
    ("public/sw.js", "SHELL_VERSION = '20.28.1163'", "D-589: sw 1163"),
]


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if not loader:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def main() -> int:
    if "--i-acknowledge-write" not in sys.argv:
        raise SystemExit("Отказ: нужен флаг --i-acknowledge-write")

    blobs = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.is_file():
            raise SystemExit(f"missing: {rel}")
        blob = p.read_bytes()
        if not blob:
            raise SystemExit(f"empty: {rel}")
        if b"\xef\xbf\xbd" in blob:
            raise SystemExit(f"U+FFFD в {rel} — стоп")
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        if needle not in blobs[rel].decode("utf-8", "replace"):
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=True)
    print("shell_guard: OK")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45)

    def run(cmd: str, check: bool = True, timeout: int = 300) -> str:
        print(f"$ {cmd[:200]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:3000])
        if err.strip():
            print(err.rstrip()[:1200], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd}")
        return out

    # 1. Snapshot
    snap = f"/root/snapshots/asgard-crm-pre-d589-{STAMP}.tgz"
    run(f"mkdir -p /root/snapshots && tar -czf {snap} -C {REMOTE} " + " ".join(FILES) + f" && ls -la {snap} | tail -1")
    print(f"snapshot: {snap}")

    # 2. Upload tar
    stage = Path(tempfile.mkdtemp(prefix="d589-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])
    tar_path = Path(tempfile.gettempdir()) / f"d589-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/d589-{STAMP}.tar.gz"
        sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")
    run("chown www-data:www-data " + " ".join(f"{REMOTE}/{r}" for r in FILES) + " 2>/dev/null || true")

    # 3. md5
    bad = []
    for rel in FILES:
        _, o, _ = ssh.exec_command(f"md5sum {REMOTE}/{rel}", timeout=30)
        got = o.read().decode("utf-8", "replace").strip().split()[0]
        if got != md5(blobs[rel]):
            bad.append((rel, got, md5(blobs[rel])))
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")
    print(f"  OK md5 {len(FILES)} files")

    # 4. Синтаксис JS до рестарта
    run(" && ".join(f"node --check {REMOTE}/{r}" for r in FILES if r.endswith(".js")) + " && echo syntax-ok")

    # 5. Рестарт CRM + здоровье
    run("systemctl restart asgard-crm")
    st = ""
    for _ in range(30):
        time.sleep(2)
        _, o, _ = ssh.exec_command("systemctl is-active asgard-crm", timeout=30)
        st = o.read().decode("utf-8", "replace").strip()
        if st == "active":
            break
    print("service:", st)
    if st != "active":
        raise SystemExit("service not active")
    time.sleep(3)
    run("curl -s -o /dev/null -w 'health:%{http_code}\\n' http://127.0.0.1:3000/api/health")
    run("journalctl -u asgard-crm --since '1 minute ago' --no-pager -o cat | grep -cE 'UnhandledRejection|uncaught' || true")

    print("=== DEPLOY OK ===", VER)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
