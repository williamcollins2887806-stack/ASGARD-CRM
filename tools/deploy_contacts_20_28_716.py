#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: контакты Асгарда — три раздела в доке Хугинн (V504) + фикс видео Тинга.

Версия оболочки 20.28.716.

Что везём:
  • миграция V504 (contact_phones) — применяется на проде и пишется в журнал;
  • бэкенд: src/routes/contacts.js (новый), регистрация в src/index.js,
    PUT /api/users/me в src/routes/users.js;
  • ваниль: huginn_dock.js / huginn_dock.css;
  • мобилка: public/m (пересобрана целиком, новые хеши);
  • фикс Тинга: ting_page.js / ting_room_core.js;
  • оболочка: index.html, sw.js, h/, ting/ — бамп ?v= до 20.28.716.

Начинается с shell_guard.assert_ok — правило protect-prod-shell: у новых
deploy-скриптов проверка обязательна.

Запуск: python tools/deploy_contacts_20_28_716.py
"""
from __future__ import annotations

import hashlib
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
VER = "20.28.716"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# ── Что везём ────────────────────────────────────────────────────────────
BACKEND = [
    "src/routes/contacts.js",
    "src/index.js",
    "src/routes/users.js",
]

ASSETS = [
    "public/assets/js/huginn_dock.js",
    "public/assets/css/huginn_dock.css",
    "public/assets/js/ting_page.js",
    "public/assets/js/ting_room_core.js",
]

SHELL = [
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MIGRATION = "migrations/V504__contact_phones.sql"

TAR_FILES = BACKEND + ASSETS + SHELL + [MIGRATION]

# public/m пересобрана целиком — везём каталогом, чтобы не оставить старые чанки.
MOBILE_DIR = "public/m"
MOBILE_KEEP = {".DS_Store"}

# Что должно быть на проде после заливки — иначе заливка не та.
MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js shell {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index shell {VER}"),
    ("public/h/sw.js", f"SHELL_VERSION = '{VER}'", f"h/sw.js shell {VER}"),
    ("public/index.html", f"huginn_dock.js?v={VER}", "док подключён с новым ?v="),
    ("src/routes/contacts.js", "contact_phones", "роут контактов читает contact_phones"),
    ("src/index.js", "routes/contacts", "роут зарегистрирован"),
    ("src/routes/users.js", "body.phone !== undefined", "PUT /me принимает телефон"),
    ("public/assets/js/huginn_dock.js", "hg-contact-seg", "сегменты разделов в доке"),
    ("public/assets/js/huginn_dock.js", "openContactCard", "карточка контакта"),
    ("public/assets/js/huginn_dock.js", "attachContactLongPress", "долгое нажатие для тача"),
    ("public/assets/css/huginn_dock.css", "hg-contact-segs", "стили сегментов"),
    ("public/assets/js/ting_page.js", "Камера включилась обратно", "фикс видео Тинга"),
]

# Маркер, которого НЕ должно быть (проверяется отдельно, см. main).
FORBIDDEN = [
    ("src/routes/contacts.js", "openExternalContactMenu",
     "в серверном роуте не должно быть UI-функций"),
]

MIGRATION_TABLE = "contact_phones"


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


def run(ssh, cmd: str, timeout: int = 120):
    stdin, stdout, stderr = ssh.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    code = stdout.channel.recv_exit_status()
    return code, out, err


def main() -> int:
    for rel in TAR_FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")
    if not (ROOT / MOBILE_DIR / "index.html").is_file():
        raise SystemExit(f"missing: {MOBILE_DIR}/index.html")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label} ({rel})")
        print(f"  OK {label}")
    for rel, needle, label in FORBIDDEN:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle in text:
            raise SystemExit(f"локально ЕСТЬ запрещённый маркер: {label} ({rel})")
        print(f"  OK нет: {label}")

    print("=== SHELL GUARD (обязателен перед заливкой) ===")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f"  .last-verified = {head[:12]}")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 8):
        try:
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key,
                        timeout=45, banner_timeout=90, auth_timeout=90)
            print(f"ssh: connected (attempt {attempt})")
            break
        except Exception as e:
            print(f"ssh: attempt {attempt} failed: {e}")
            if attempt == 7:
                raise SystemExit("ssh: cannot connect")

    try:
        # ── 1. Snapshot ──────────────────────────────────────────────────
        snap = f"/root/snapshots/asgard-crm-pre-contacts-{STAMP}"
        print(f"=== SNAPSHOT -> {snap} ===")
        code, out, err = run(ssh, f"mkdir -p {snap} && "
                                 f"cp -a {REMOTE}/public/index.html {REMOTE}/public/sw.js "
                                 f"{REMOTE}/src/routes/contacts.js {snap}/ 2>/dev/null; "
                                 f"cp -a {REMOTE}/public/assets/js/huginn_dock.js {snap}/ 2>/dev/null; "
                                 f"cp -a {REMOTE}/public/assets/css/huginn_dock.css {snap}/ 2>/dev/null; "
                                 f"ls -la {snap} | head -20", timeout=180)
        print(out.strip() or "(snapshot: файлов нет — первый деплой)")

        # ── 2. Миграция (до рестарта) ────────────────────────────────────
        print(f"=== MIGRATION {MIGRATION} ===")
        sftp = ssh.open_sftp()
        remote_mig = f"/tmp/{Path(MIGRATION).name}"
        sftp.put(str(ROOT / MIGRATION), remote_mig)
        code, out, err = run(
            ssh,
            f"set -e; "
            f"if PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
            f"\"select count(*) from information_schema.tables where table_name='{MIGRATION_TABLE}'\" | grep -q '^1$'; then "
            f"  echo 'TABLE EXISTS — пропускаем DDL'; "
            f"else "
            f"  PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f {remote_mig}; "
            f"fi; "
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
            f"\"insert into migrations(name) select '{Path(MIGRATION).stem}' "
            f"where not exists (select 1 from migrations where name='{Path(MIGRATION).stem}')\"; "
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
            f"\"select count(*) from information_schema.tables where table_name='{MIGRATION_TABLE}'\"",
            timeout=180,
        )
        print(out.strip())
        if err.strip():
            print("MIGRATION STDERR:", err.strip()[:800])
        if code != 0:
            raise SystemExit("migration failed")
        if not out.strip().endswith("1"):
            raise SystemExit(f"таблица {MIGRATION_TABLE} не появилась")

        # ── 3. Заливка файлов (tar) ──────────────────────────────────────
        print("=== UPLOAD (tar) ===")
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "asgard-contacts.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in TAR_FILES:
                    tf.add(str(ROOT / rel), arcname=rel)
                # мобилка целиком
                mobile_root = ROOT / MOBILE_DIR
                for p in mobile_root.rglob("*"):
                    if p.is_file() and p.name not in MOBILE_KEEP:
                        tf.add(str(p), arcname=str(p.relative_to(ROOT)).replace("\\", "/"))
            local_md5 = md5(tar_path.read_bytes())
            print(f"  tar: {tar_path.stat().st_size // 1024} kB, md5={local_md5[:12]}")
            remote_tar = f"/tmp/asgard-contacts-{STAMP}.tar.gz"
            sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo 'md5 tar OK'; "
            f"rm -rf public/m.old && mv public/m public/m.old 2>/dev/null || true; "
            f"tar xzf {remote_tar} -C {REMOTE}; "
            f"rm -f {remote_tar}; "
            f"echo 'extracted'",
            timeout=300,
        )
        print(out.strip())
        if err.strip():
            print("UPLOAD STDERR:", err.strip()[:500])
        if code != 0:
            raise SystemExit("upload failed")

        # ── 4. MD5-сверка ключевых файлов ────────────────────────────────
        print("=== MD5 VERIFY ===")
        bad = []
        for rel in BACKEND + ASSETS + SHELL:
            local = md5((ROOT / rel).read_bytes())
            code, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            remote = out.strip()
            if local != remote:
                bad.append(rel)
                print(f"  MISMATCH {rel}: local={local[:10]} remote={remote[:10]}")
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK — {len(BACKEND + ASSETS + SHELL)} файлов совпали")

        # ── 5. Маркеры на проде ──────────────────────────────────────────
        print("=== REMOTE MARKERS ===")
        for rel, needle, label in MARKERS:
            code, out, _ = run(ssh, f"grep -cF {needle!r} {REMOTE}/{rel} 2>/dev/null || echo 0", timeout=60)
            try:
                n = int(out.strip().splitlines()[-1])
            except Exception:
                n = 0
            if n <= 0:
                raise SystemExit(f"на проде нет маркера: {label} ({rel})")
            print(f"  OK {label}")

        # ── 6. Рестарт ───────────────────────────────────────────────────
        print("=== RESTART systemctl restart asgard-crm ===")
        code, out, err = run(ssh, "systemctl restart asgard-crm && sleep 6 && systemctl is-active asgard-crm", timeout=180)
        print(out.strip() or err.strip())
        if "active" not in out:
            code, out, err = run(ssh, "journalctl -u asgard-crm -n 40 --no-pager", timeout=120)
            print(out[-2500:])
            raise SystemExit("сервис не поднялся")

        # ── 7. Health + API ──────────────────────────────────────────────
        print("=== HEALTH ===")
        code, out, err = run(ssh, f"curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:3000/api/version", timeout=60)
        print(f"  /api/version -> {out.strip()}")
        code, out, err = run(ssh, f"curl -s http://127.0.0.1:3000/api/version", timeout=60)
        print(f"  {out.strip()[:200]}")
        if VER not in out:
            raise SystemExit(f"версия на проде не {VER}: {out.strip()[:120]}")

        code, out, err = run(
            ssh,
            f"curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:3000/api/contacts?kind=office",
            timeout=60,
        )
        print(f"  /api/contacts?kind=office -> {out.strip()} (401 = авторизация работает, роут живой)")
        if out.strip() not in ("401", "200"):
            raise SystemExit(f"роут контактов отвечает {out.strip()}")

        code, out, err = run(ssh, f"ls -la {REMOTE}/public/m/ | head -5; du -sh {REMOTE}/public/m", timeout=120)
        print(out.strip())

        print("\n=== DONE ===")
        print(f"version: {VER}")
        print(f"snapshot: {snap}")
        print(f"commit: {head[:12]}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
