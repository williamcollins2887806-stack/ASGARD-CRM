#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.982: очередь РП с контекстом ТО + фикс скачивания файла.

Что везём (только эта задача, из рабочего дерева — правки ещё не в коммите):

  Очередь РП (02.12.2026):
  • src/routes/pm-duty.js                — батч-обогащение очереди (комментарий ТО,
                                            платное участие, привлечённые, непрочитанные)
  • public/assets/js/pm_duty.js          — рендер комментария ТО, бейджа участия,
                                            аватаров привлечённых, колокольчика
  • public/assets/css/app.css            — стили новых элементов + фикс `.muted`
  • public/assets/css/premium-tender-gold.css

  Скачивание файла (D-455):
  • src/routes/files.js                  — /preview/doc/:id отдаёт filename
  • public/assets/js/doc_preview.js      — кнопка «Скачать» строит ссылку по filename

  Оболочка: public/{index.html,sw.js,h/index.html,h/sw.js,ting/index.html,ting-tv/index.html}

НЕ везём чужие грязные правки (face-id, telephony, mimir, m/*, …).

Запуск: python tools/deploy_pm_duty_to_context_20_28_981.py
"""
from __future__ import annotations

import hashlib
import io
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402
import shell_guard  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.982"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    # очередь РП
    "src/routes/pm-duty.js",
    "public/assets/js/pm_duty.js",
    "public/assets/css/app.css",
    "public/assets/css/premium-tender-gold.css",
    # скачивание файла
    "src/routes/files.js",
    "public/assets/js/doc_preview.js",
    # оболочка
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/index.html", f"pm_duty.js?v={VER}", "pm_duty с новым ?v="),
    ("public/index.html", f"doc_preview.js?v={VER}", "doc_preview с новым ?v="),
    # очередь РП
    ("public/assets/js/pm_duty.js", "pm-duty-to-comment", "комментарий ТО в очереди"),
    ("public/assets/js/pm_duty.js", "pm-duty-bell", "колокольчик непрочитанных"),
    ("public/assets/js/pm_duty.js", "participationBadgeHtml", "бейдж участия"),
    ("public/assets/js/pm_duty.js", "collaboratorsHtml", "привлечённые участники"),
    ("public/assets/css/app.css", ".pm-duty-to-comment", "стили комментария ТО"),
    ("public/assets/css/app.css", ".pm-duty-bell", "стили колокольчика"),
    ("src/routes/pm-duty.js", "loadQueueThreadContext", "батч-контекст очереди"),
    # скачивание
    ("src/routes/files.js", "filename: hit.doc.filename || null", "filename в метаданных"),
    ("public/assets/js/doc_preview.js", "state.filename", "кнопка берёт filename"),
]


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def run(ssh, cmd: str, timeout: int = 180):
    # Порядок важен: сначала читаем потоки, потом берём exit_status. Иначе
    # recv_exit_status() может вернуть -1 (гонка), и успешный шаг считается
    # провалом — ровно этот ложный FAIL случился на первом прогоне.
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    code = o.channel.recv_exit_status()
    return code, out, err


def connect():
    key = load_pkey(SSH_KEY)
    for attempt in range(1, 40):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key,
                        timeout=25, banner_timeout=25, auth_timeout=25)
            print(f"  ssh: подключился с {attempt}-й попытки")
            return ssh
        except Exception as ex:
            if attempt % 5 == 0:
                print(f"  ssh: попытка {attempt} — {type(ex).__name__}: {ex}")
            time.sleep(3)
    raise SystemExit("ssh: не удалось подключиться")


def main() -> int:
    print(f"=== FILES: {len(CORE)} ===")
    for rel in CORE:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    print("=== SYNTAX ===")
    for rel in ("src/routes/pm-duty.js", "src/routes/files.js",
                "public/assets/js/pm_duty.js", "public/assets/js/doc_preview.js"):
        subprocess.check_call(["node", "--check", rel], cwd=str(ROOT))
        print(f"  OK {rel}")

    print("=== SHELL GUARD ===")
    # Дерево грязное (чужие WIP), поэтому scoped deploy: проверяем оболочку,
    # UTF-8/mojibake и ?v= на ожидаемой версии; список файлов жёстко ограничен.
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard expect={VER} (scoped deploy)")

    print("=== SSH ===")
    ssh = connect()
    try:
        _, out, _ = run(ssh, f"grep -o \"SHELL_VERSION = '[0-9.]*'\" {REMOTE}/public/sw.js")
        prod_before = (out.strip().split("'")[1] if "'" in out else "").strip()
        print(f"  прод ДО: {prod_before or '(?)'}")

        snap = f"/root/snapshots/asgard-crm-pre-pmduty-{STAMP}"
        print(f"=== SNAPSHOT -> {snap} ===")
        snap_srcs = " ".join(f"{REMOTE}/{rel}" for rel in CORE)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a --parents {snap_srcs} {snap}/ 2>/dev/null; du -sh {snap}",
            timeout=300,
        )
        print(f"  {out.strip() or err.strip()}")
        if code != 0:
            raise SystemExit("snapshot failed")

        print("=== UPLOAD (working tree) ===")
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in CORE:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            print(f"  tar {tar_path.stat().st_size // 1024} kB md5={local_md5[:12]} files={len(CORE)}")
            remote_tar = f"/tmp/asgard-pmduty-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"chown www-data:www-data "
            + " ".join(f"{REMOTE}/{rel}" for rel in CORE)
            + " 2>/dev/null || true; echo '  extracted'",
            timeout=600,
        )
        print(out.strip() or err.strip()[:500])
        if code != 0:
            raise SystemExit(f"upload failed: {err[:400]}")

        print("=== MD5 VERIFY (core) ===")
        bad = []
        for rel in CORE:
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK — {len(CORE)} core files")

        print("=== REMOTE MARKERS ===")
        checks_py = ["from pathlib import Path", f"root=Path({REMOTE!r})", "bad=[]"]
        for rel, needle, label in MARKERS:
            checks_py.append(
                f"t=(root/{rel!r}).read_text(encoding='utf-8',errors='replace'); "
                f"ok={needle!r} in t; print(('OK' if ok else 'FAIL'), {label!r}); "
                f"bad.append({rel!r}) if not ok else None"
            )
        checks_py.append("raise SystemExit('marker fail') if bad else print('MARKERS_OK')")
        remote_py = f"/tmp/pmduty-markers-{STAMP}.py"
        with ssh.open_sftp() as sftp:
            with sftp.file(remote_py, "w") as rf:
                rf.write("\n".join(checks_py) + "\n")
        code, out, err = run(ssh, f"python3 {remote_py}", timeout=60)
        print(out.strip() or err.strip()[:400])
        # Судим по содержимому: paramiko отдаёт -1, если канал уже закрыт после
        # полного вычитывания потоков, и это не признак провала проверки.
        if "MARKERS_OK" not in out:
            raise SystemExit("remote markers failed")

        print("=== SYNTAX (remote) ===")
        for rel in ("src/routes/pm-duty.js", "src/routes/files.js",
                    "public/assets/js/pm_duty.js", "public/assets/js/doc_preview.js"):
            code, out, err = run(ssh, f"cd {REMOTE} && node --check {rel} && echo OK", timeout=90)
            if "OK" not in out:
                raise SystemExit(f"syntax: {rel}: {err[:300]}")
            print(f"  OK {rel}")

        print("=== RESTART ===")
        code, out, err = run(
            ssh, "systemctl restart asgard-crm && sleep 10 && systemctl is-active asgard-crm", timeout=240)
        print(f"  {out.strip() or err.strip()}")
        if "active" not in out:
            _, log, _ = run(ssh, "journalctl -u asgard-crm -n 80 --no-pager")
            print(log[-2500:])
            raise SystemExit("service not active")

        print("=== HEALTH ===")
        ok = False
        for i in range(1, 8):
            _, out, _ = run(ssh, "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true", timeout=30)
            print(f"  try {i}: {out.strip()}")
            if out.strip() == "200":
                ok = True
                break
            time.sleep(2)
        if not ok:
            raise SystemExit("health not 200")

        print(f"=== DEPLOY OK {VER} ===")
        print(f"  snapshot: {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
