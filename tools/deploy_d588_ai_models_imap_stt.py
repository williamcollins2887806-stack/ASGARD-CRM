#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-588 (25.12.2026): deepseek 1017 → 1214, PlusVibe без :mint,
IMAP-шум, уведомления о казне, STT RouterAI, v2-чанк Composer.

Файлы (CRM):
  - src/services/ai-models.js             — DEFAULT 1214, маппинг PlusVibe 1214, legacy/цены
  - src/services/llm-balance-watch-cron.js — дефолт 1214, _recipients без несуществующих колонок
  - src/services/log-monitor-cron.js       — IMAP Connection failed → шум (ignore)
  - src/services/speechkit.js              — STT_PROVIDER по умолчанию routerai
  - src/services/transcribe-routerai.js    — STT не блокируется backup-шлюзом
  - src/routes/telephony.js                — /transcribe принимает RouterAI STT
  - src/routes/admin-system.js             — паспорт: модель 1214
  - public/v2/assets/index-DlBN6vAa.js     — чанк Composer: 1017 → 1214

Оболочка не меняется.
Порядок: маркеры → shell_guard → snapshot → upload → md5 → node --check → restart → health → лог.

Запуск: python tools/deploy_d588_ai_models_imap_stt.py --i-acknowledge-write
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

VER = "20.28.1156"
SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/services/ai-models.js",
    "src/services/llm-balance-watch-cron.js",
    "src/services/log-monitor-cron.js",
    "src/services/speechkit.js",
    "src/services/transcribe-routerai.js",
    "src/routes/telephony.js",
    "src/routes/admin-system.js",
    "public/v2/assets/index-DlBN6vAa.js",
]

MARKERS = [
    ("src/services/ai-models.js", "const MODEL_DEFAULT = 'deepseek/deepseek-v4.1-flash-1214'",
     "D-588: DEFAULT = 1214"),
    ("src/services/ai-models.js", "const PLUSVIBE_DEFAULT_MODEL = 'deepseek-v4.1-flash-1214'",
     "D-588: PlusVibe живой 1214"),
    ("src/services/llm-balance-watch-cron.js", "COALESCE(name, login, 'ID ' || id)",
     "D-588: _recipients без full_name/fio"),
    ("src/services/log-monitor-cron.js", "'\\\\[IMAP\\\\] Connection failed for account'",
     "D-588: IMAP Connection failed → шум"),
    ("src/services/speechkit.js", "process.env.STT_PROVIDER || 'routerai'",
     "D-588: STT только routerai по умолчанию"),
    ("src/services/transcribe-routerai.js", "const usePrimary = !ep || ep.gateway === 'backup'",
     "D-588: STT не блокирует backup-шлюз"),
    ("src/routes/telephony.js", "transcribe-routerai').isConfiguredAsync()",
     "D-588: /transcribe принимает RouterAI"),
    ("src/routes/admin-system.js", "deepseek/deepseek-v4.1-flash-1214",
     "D-588: паспорт 1214"),
    ("public/v2/assets/index-DlBN6vAa.js", "deepseek/deepseek-v4.1-flash-1214",
     "D-588: v2 Composer 1214"),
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
    snap = f"/root/snapshots/asgard-crm-pre-d588-{STAMP}.tgz"
    run(f"mkdir -p /root/snapshots && tar -czf {snap} -C {REMOTE} " + " ".join(FILES) + f" && ls -la {snap} | tail -1")
    print(f"snapshot: {snap}")

    # 2. Upload tar с повторением переводов строк как в исходниках (CRLF/LF)
    stage = Path(tempfile.mkdtemp(prefix="d588-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])
    tar_path = Path(tempfile.gettempdir()) / f"d588-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/d588-{STAMP}.tar.gz"
        sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")
    run("chown www-data:www-data " + " ".join(f"{REMOTE}/{r}" for r in FILES) + " 2>/dev/null || true")

    # 3. md5
    bad = []
    for rel in FILES:
        _, o, _ = ssh.exec_command(f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
        got = o.read().decode("utf-8", "replace").strip()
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
    run("journalctl -u asgard-crm --since '1 minute ago' --no-pager -o cat | grep -cE 'UnhandledRejection|uncaught|MODEL_DEFAULT is not defined' || true")

    print("=== DEPLOY OK ===", VER)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
