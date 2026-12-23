#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy ОБС-писем (22.12.2026): 8570 / Word=PDF / пересоздание / удаление / договор.

Файлы: backend (doc-registry, payment-invoices, obs-letter*, obs-contract-default)
+ desktop JS (doc-hub.js, obs-letter-modal.js) + shell 20.28.1145.

Запуск: python tools/deploy_obs_letters_20_28_1145.py --i-acknowledge-write
"""
import sys, tarfile, tempfile, time, hashlib
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import shell_guard  # noqa: E402
import paramiko

VER = "20.28.1145"
SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/services/obs-contract-default.js",
    "src/services/obs-letter.js",
    "src/services/obs-letter-registry.js",
    "src/routes/doc-registry.js",
    "src/routes/payment-invoices.js",
    "src/lib/director-roles.js",
    "public/assets/js/doc-hub.js",
    "public/assets/js/obs-letter-modal.js",
    "public/sw.js",
    "public/index.html",
    "public/h/sw.js",
    "public/h/index.html",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("src/services/obs-contract-default.js", "pickLastUsedSubcontractId", "договор по умолчанию"),
    ("src/services/obs-letter-registry.js", "if (opts.force && doc.obs_letter_doc_id)", "recreate гасит старую редакцию"),
    ("src/routes/doc-registry.js", "savedDocx", "letter-file отдаёт сохранённый DOCX"),
    ("src/routes/doc-registry.js", "X-Obs-Letter-Source', 'saved-file'", "letter-file отдаёт сохранённый PDF"),
    ("src/routes/payment-invoices.js", "registry.saveObsLetter(db, docId", "фон директора через saveObsLetter"),
    ("public/assets/js/obs-letter-modal.js", "existingLetterId", "модалка пересоздаёт"),
    ("public/assets/js/doc-hub.js", "data-obs-del", "клик удаления в карточке"),
    ("public/sw.js", "SHELL_VERSION = '20.28.1145'", "shell 20.28.1145"),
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
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        if needle not in blobs[rel].decode("utf-8", "replace"):
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    print("=== 0. PRE-FLIGHT shell_guard ===")
    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=True)
    print("shell_guard: OK")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45)

    def run(cmd: str, check: bool = True, timeout: int = 900) -> str:
        print(f"$ {cmd[:220]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:4000])
        if err.strip():
            print(err.rstrip()[:1500], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd}")
        return out

    # cache-busting sanity: prod не должен быть уже на VER с другим sw.js
    _, o, _ = ssh.exec_command(f"grep -m1 -oE \"SHELL_VERSION = '[0-9.]+'\" {REMOTE}/public/sw.js", timeout=30)
    prod_sw_line = o.read().decode("utf-8", "replace").strip()
    print("prod sw:", prod_sw_line)
    if VER in prod_sw_line:
        raise SystemExit("СТОП: на проде уже SHELL_VERSION=" + VER + " — бамп не сработал")

    snap = f"/root/snapshots/asgard-crm-pre-obs-letters-{STAMP}.tgz"
    snap_list = " ".join(FILES)
    run(
        f"mkdir -p /root/snapshots && tar -czf {snap} -C {REMOTE} {snap_list} 2>/dev/null || true; "
        f"ls -la {snap} | tail -1"
    )
    print(f"snapshot: {snap}")

    stage = Path(tempfile.mkdtemp(prefix="obs-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])
    tar_path = Path(tempfile.gettempdir()) / f"obs-letters-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/obs-letters-{STAMP}.tar.gz"
        sftp.put(str(tar_path), remote_tar)

    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")
    run(f"chown www-data:www-data " + " ".join(f"{REMOTE}/{r}" for r in FILES) + " 2>/dev/null || true")

    bad = []
    for rel in FILES:
        _, o, _ = ssh.exec_command(f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
        got = o.read().decode("utf-8", "replace").strip()
        if got != md5(blobs[rel]):
            bad.append(rel)
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")
    print(f"  OK md5 {len(FILES)} files")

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

    run("curl -s -o /dev/null -w 'health:%{http_code}\\n' http://127.0.0.1:3000/api/health")
    run("curl -s http://127.0.0.1:3000/api/version")
    run(f"cd {REMOTE} && echo SHELL=$(grep -o \"ASGARD_SHELL_VERSION = '[^']*'\" public/index.html)")
    run(f"cd {REMOTE} && grep -c pickLastUsedSubcontractId src/services/obs-contract-default.js")
    run("journalctl -u asgard-crm -n 60 --no-pager | grep -cE 'DatabaseError|UnhandledRejection|uncaught|Error:' || true")
    print("=== DEPLOY OK ===", VER)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
