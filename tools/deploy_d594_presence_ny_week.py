#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-594 (28.12.2026): недельный гейт присутствия — «осталось 2» на праздничной неделе.

Симптом: сотрудник отметил все 3 рабочих дня (28–30.12), нажал «В строй» — сервер
ответил `week_incomplete` «Отметь все рабочие дни недели — осталось 2».
Причина: в POST /api/daily-presence/week календарь праздников/переносов грузился только
на диапазон присланных дат (28–30.12) → 31.12 (shift) и 01.01 (holiday) в cal не попадали,
weekWorkdays считал их рабочими.

Файл (CRM):
  - src/routes/daily-presence.js — calendarRange на всю неделю пн–вс (mondayW..+6)
Оболочка не меняется (20.28.1164).

Запуск: python tools/deploy_d594_presence_ny_week.py --i-acknowledge-write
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

VER = "20.28.1164"
SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/routes/daily-presence.js",
]

MARKERS = [
    ("src/routes/daily-presence.js", "Календарь берём на ВСЮ неделю", "D-594: календарь на всю неделю"),
    ("src/routes/daily-presence.js", "const cal = await calendarRange(mondayW, sundayW);", "D-594: mondayW..sundayW"),
    ("src/routes/daily-presence.js", "week_incomplete", "D-594: гейт D-330 на месте"),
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

    snap = f"/root/snapshots/asgard-crm-pre-d594-{STAMP}.tgz"
    run(f"mkdir -p /root/snapshots && tar -czf {snap} -C {REMOTE} " + " ".join(FILES) + f" && ls -la {snap} | tail -1")
    print(f"snapshot: {snap}")

    stage = Path(tempfile.mkdtemp(prefix="d594-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])
    tar_path = Path(tempfile.gettempdir()) / f"d594-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/d594-{STAMP}.tar.gz"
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

    run(f"node --check {REMOTE}/src/routes/daily-presence.js && echo syntax-ok")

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
    run(f"grep -c 'calendarRange(mondayW, sundayW)' {REMOTE}/src/routes/daily-presence.js")
    run("journalctl -u asgard-crm --since '1 minute ago' --no-pager -o cat | grep -cE 'UnhandledRejection|uncaught' || true")

    print("=== DEPLOY OK ===", VER)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
