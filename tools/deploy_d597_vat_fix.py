#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-597 (28.12.2026): НДС расходов, потерянный при вводе/восстановлении.

Данные уже исправлены на проде (fix_expense_vat_from_registry.js --apply):
1 172 строки work_expenses, НДС 33 970 266,92 ₽ (в т.ч. #424 — 1 782 682,26 ₽).

Код:
  - src/services/vat-calc.js: resolveExpense при vat_amount=0 + vat_rate>0 +
    vat_basis='net' возвращает inconsistent:true, vatMissing:true — строка не
    считается молча «нетто», попадает в «строки под сверку».
  - src/routes/works.js: financial-summary добавляет такие строки в data_quality
    с reason='vat_missing_with_rate' (раньше молчали).
  - tools/fix_expense_vat_from_registry.js — идемпотентный восстановитель из
    doc_registry (dry-run / --apply / --work N).
  - tools/restore_lost_work_expenses.js — при восстановлении теперь пишет
    vat_rate/vat_amount/amount_ex_vat/vat_basis (не теряет НДС).

Запуск: python tools/deploy_d597_vat_fix.py --i-acknowledge-write
"""
import hashlib
import sys
import tarfile
import tempfile
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import shell_guard  # noqa: E402
import paramiko

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/services/vat-calc.js",
    "src/routes/works.js",
]

MARKERS = [
    ("src/services/vat-calc.js", "vatMissing: true", "D-597: vat-calc помечает потерянный НДС"),
    ("src/routes/works.js", "vat_missing_with_rate", "D-597: financial-summary строка под сверку"),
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
        blob = p.read_bytes()
        if not blob or b"\xef\xbf\xbd" in blob:
            raise SystemExit(f"bad blob: {rel}")
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        if needle not in blobs[rel].decode("utf-8", "replace"):
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    shell_guard.assert_ok(base_dir=str(ROOT), deploy_gate=True)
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
            print(out.rstrip()[:2000])
        if err.strip():
            print(err.rstrip()[:1200], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd}")
        return out

    snap = f"/root/snapshots/asgard-crm-pre-d597-{STAMP}.tgz"
    run(f"mkdir -p /root/snapshots && tar -czf {snap} -C {REMOTE} " + " ".join(FILES) + f" && ls -la {snap} | tail -1")
    print(f"snapshot: {snap}")

    stage = Path(tempfile.mkdtemp(prefix="d597-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])
    tar_path = Path(tempfile.gettempdir()) / f"d597-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/d597-{STAMP}.tar.gz"
        sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")
    run("chown www-data:www-data " + " ".join(f"{REMOTE}/{r}" for r in FILES) + " 2>/dev/null || true")

    bad = []
    for rel in FILES:
        _, o, _ = ssh.exec_command(f"md5sum {REMOTE}/{rel}", timeout=30)
        got = o.read().decode("utf-8", "replace").strip().split()[0]
        if got != md5(blobs[rel]):
            bad.append((rel, got, md5(blobs[rel])))
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")
    print(f"  OK md5 {len(FILES)} files")

    run(f"node --check {REMOTE}/src/services/vat-calc.js && node --check {REMOTE}/src/routes/works.js && echo js-syntax-ok")
    run("systemctl restart asgard-crm && sleep 6 && systemctl is-active asgard-crm")
    run("curl -fsS -o /dev/null -w 'health=%{http_code}\\n' http://127.0.0.1:3000/api/health")

    print("=== DEPLOY OK (D-597) ===")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
