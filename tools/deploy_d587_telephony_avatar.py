#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-587 (23.12.2026): плечо GSM (shoulder insert) + EACCES на python venv.

Файлы:
  - src/routes/telephony.js        — касты $6::timestamptz / $7::timestamptz / $6::timestamptz::timestamp
  - src/services/employee-avatar.js — catch-гарды терпят EACCES (fallback на системный Pillow)
  - face-id/deploy/install.sh      — ACL ubuntu на /opt/asgard-face (идемпотентно)
    (едет в /opt/asgard-face/deploy/install.sh, сервис face не перезапускаем)

Оболочка не меняется (SHELL_VERSION остаётся какой есть на проде).
Порядок: маркеры → shell_guard → snapshot → upload → md5 → restart asgard-crm → health → лог.

Запуск: python tools/deploy_d587_telephony_avatar.py --i-acknowledge-write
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

VER = "20.28.1150"
SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
FACE_DIR = "/opt/asgard-face"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# Файлы в CRM (src) — едут в REMOTE
CRM_FILES = [
    "src/routes/telephony.js",
    "src/services/employee-avatar.js",
]
# Файл стенда face — едет в FACE_DIR
FACE_FILES = [
    "face-id/deploy/install.sh",
]
FACE_REMOTE_MAP = {
    "face-id/deploy/install.sh": f"{FACE_DIR}/deploy/install.sh",
}

MARKERS = [
    ("src/routes/telephony.js", "$6::timestamptz,$7::timestamptz,$6::timestamptz::timestamp",
     "D-587: касты плеча GSM"),
    ("src/services/employee-avatar.js", "ENOENT|not recognized|No module named|ImportError|EACCES",
     "D-587: EACCES в catch OpenCV-пути"),
    ("src/services/employee-avatar.js", "ENOENT|not recognized|No module named|EACCES",
     "D-587: EACCES в catch Pillow/ImageMagick"),
    ("face-id/deploy/install.sh", 'setfacl -m u:ubuntu:r-x "$APP"',
     "D-587: ACL ubuntu в install.sh"),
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

    all_local = CRM_FILES + FACE_FILES
    blobs = {}
    for rel in all_local:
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

    # 1. Snapshot (CRM-файлы + install.sh стенда)
    snap = f"/root/snapshots/asgard-crm-pre-d587-{STAMP}.tgz"
    run(
        f"mkdir -p /root/snapshots && tar -czf {snap} -C {REMOTE} "
        + " ".join(CRM_FILES)
        + f" -C {FACE_DIR} deploy/install.sh 2>/dev/null || true; ls -la {snap} | tail -1"
    )
    print(f"snapshot: {snap}")

    # 2. Stage tar: CRM-файлы (пути от корня REMOTE)
    stage = Path(tempfile.mkdtemp(prefix="d587-"))
    for rel in CRM_FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])

    tar_path = Path(tempfile.gettempdir()) / f"d587-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in CRM_FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/d587-{STAMP}.tar.gz"
        sftp.put(str(tar_path), remote_tar)

    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")
    run("chown www-data:www-data " + " ".join(f"{REMOTE}/{r}" for r in CRM_FILES) + " 2>/dev/null || true")

    # 3. install.sh стенда face (без рестарта face-сервиса)
    stage_face = Path(tempfile.mkdtemp(prefix="d587-face-"))
    for rel in FACE_FILES:
        dest = stage_face / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        # bash-скрипт на проде в LF: локальная CRLF-версия сломала бы shebang
        dest.write_bytes(blobs[rel].replace(b"\r\n", b"\n"))
    tar_face = Path(tempfile.gettempdir()) / f"d587-face-{STAMP}.tar.gz"
    with tarfile.open(tar_face, "w:gz") as tar:
        for rel in FACE_FILES:
            tar.add(stage_face / rel, arcname=rel)
    with ssh.open_sftp() as sftp:
        remote_tar_face = f"/tmp/d587-face-{STAMP}.tar.gz"
        sftp.put(str(tar_face), remote_tar_face)
    # распакуем во временный каталог и кладём на место с сохранением владельца www-data
    run(
        f"mkdir -p /tmp/d587-face-{STAMP} && tar -xzf {remote_tar_face} -C /tmp/d587-face-{STAMP} && "
        f"install -o www-data -g www-data -m 0666 /tmp/d587-face-{STAMP}/face-id/deploy/install.sh "
        f"{FACE_DIR}/deploy/install.sh && "
        f"rm -rf /tmp/d587-face-{STAMP} {remote_tar_face}"
    )

    # 4. md5 сверка всех залитых файлов (CRM — CRLF как локально; install.sh — LF)
    bad = []
    for rel in CRM_FILES:
        _, o, _ = ssh.exec_command(f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
        got = o.read().decode("utf-8", "replace").strip()
        if got != md5(blobs[rel]):
            bad.append((rel, got, md5(blobs[rel])))
    for rel in FACE_FILES:
        _, o, _ = ssh.exec_command(f"md5sum {FACE_REMOTE_MAP[rel]} | cut -d' ' -f1", timeout=30)
        got = o.read().decode("utf-8", "replace").strip()
        # на проде файл в LF, локально CRLF — сверяем LF-нормализованный md5
        expected = md5(blobs[rel].replace(b"\r\n", b"\n"))
        if got != expected:
            bad.append((rel, got, expected))
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")
    print(f"  OK md5 {len(all_local)} files")

    # 5. Синтаксис JS на проде перед рестартом
    run(f"node --check {REMOTE}/src/routes/telephony.js && node --check {REMOTE}/src/services/employee-avatar.js && echo syntax-ok")

    # 6. Рестарт CRM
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
    run("journalctl -u asgard-crm --since '1 minute ago' --no-pager -o cat | grep -cE 'UnhandledRejection|uncaught|inconsistent types' || true")

    # 7. Маркер на проде: новый SQL реально в залитом файле
    run(f"grep -c '6::timestamptz::timestamp' {REMOTE}/src/routes/telephony.js")
    run(f"grep -c 'EACCES' {REMOTE}/src/services/employee-avatar.js")

    print("=== DEPLOY OK ===", VER)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
