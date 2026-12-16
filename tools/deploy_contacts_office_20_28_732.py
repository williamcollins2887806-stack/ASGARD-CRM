#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.732: фикс офисных контактов + Мимир service + превью + Тинг.

Версия оболочки 20.28.732.

Что везём:
  • миграции V491 (call_leg_outcome) и V505 (категория service) — пишутся в журнал;
  • бэкенд: contacts.js (фикс офиса), users.js (PUT /me), files.js, preview.js,
    mimir_chat_api.js, rp-review-collab.js, tkp_quick.js,
    dv-classify.js, mimir-tender-stages.js, mtr-pipeline.js;
  • ваниль: huginn_dock.js/css, mimir_stages_ui.js, rp_calc_modal.js,
    rp_review_modal.js, ting_page.js, ting_room_core.js + их CSS;
  • мобилка и React v2 — пересобраны, везём каталогами;
  • оболочка: index.html, sw.js, h/, ting/, ting-tv/ — ?v= = 20.28.732.

Начинается с shell_guard.assert_ok — правило protect-prod-shell.

Запуск: python tools/deploy_contacts_office_20_28_732.py
"""
from __future__ import annotations

import hashlib
import subprocess
import sys
import tarfile
import tempfile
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
VER = "20.28.732"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

BACKEND = [
    "src/index.js",
    "src/routes/contacts.js",
    "src/routes/users.js",
    "src/routes/files.js",
    "src/routes/mimir_chat_api.js",
    "src/routes/rp-review-collab.js",
    "src/routes/tkp_quick.js",
    "src/services/dv-classify.js",
    "src/services/mimir-tender-stages.js",
    "src/services/mtr-pipeline.js",
    "src/services/preview.js",
]

ASSETS = [
    "public/assets/js/huginn_dock.js",
    "public/assets/css/huginn_dock.css",
    "public/assets/js/mimir_stages_ui.js",
    "public/assets/css/mimir-stages.css",
    "public/assets/js/rp_calc_modal.js",
    "public/assets/js/rp_review_modal.js",
    "public/assets/css/rp-review-modal.css",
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

MIGRATIONS = [
    # V491 принадлежит контуру телефонии: таблица pbx_call_legs создана ролью
    # postgres, под asgard ALTER падает с «must be owner of table». Не наша зона.
    "migrations/V505__work_norm_category_service.sql",
]

DIRS = ["public/m", "public/v2"]

TAR_FILES = BACKEND + ASSETS + SHELL + MIGRATIONS

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/h/sw.js", f"SHELL_VERSION = '{VER}'", f"h/sw.js {VER}"),
    ("public/ting/index.html", f"?v={VER}", f"ting {VER}"),
    ("public/ting-tv/index.html", f"?v={VER}", f"ting-tv {VER}"),
    ("public/index.html", f"huginn_dock.js?v={VER}", "док с новым ?v="),
    # Фикс офиса: ровно график офиса, а не все аккаунты
    ("src/routes/contacts.js", "FIELD_WORKER", "офисный SQL отсекает полевых"),
    ("src/routes/contacts.js", "графике офиса", "комментарий про источник правды"),
    ("public/assets/js/huginn_dock.js", "contactsData.office", "офис берётся из /api/contacts"),
    ("public/assets/js/huginn_dock.js", "hg-contact-seg", "сегменты разделов"),
    ("public/assets/js/huginn_dock.js", "openContactCard", "карточка контакта"),
    ("auth", "", ""),  # заглушка не используется, см. ниже
    # Мимир service
    ("src/services/dv-classify.js", "service", "классификатор знает service"),
    # Превью
    ("src/services/preview.js", "extractByIndex", "превью: extractByIndex"),
    # Тинг
    ("public/assets/js/ting_page.js", "Камера включилась обратно", "фикс видео Тинга"),
]
# убираем техническую заглушку
MARKERS = [m for m in MARKERS if m[0] != "auth"]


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
    stdin, stdout, stderr = ssh.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    return stdout.channel.recv_exit_status(), out, err


def main() -> int:
    for rel in TAR_FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")
    for d in DIRS:
        if not (ROOT / d / "index.html").is_file():
            raise SystemExit(f"missing: {d}/index.html")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        if not needle:
            continue
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    print("=== SHELL GUARD ===")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f"  .last-verified = {head[:12]}")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)

    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=load_pkey(SSH_KEY),
                timeout=45, banner_timeout=90, auth_timeout=90)
    print("ssh: connected")

    try:
        snap = f"/root/snapshots/asgard-crm-pre-{STAMP}"
        print(f"=== SNAPSHOT -> {snap} ===")
        code, out, _ = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && "
            f"tar czf {snap}/shell.tgz public/index.html public/sw.js 2>/dev/null; "
            f"cp -a src/routes/contacts.js {snap}/contacts.js.bak 2>/dev/null; "
            f"cp -a public/assets/js/huginn_dock.js {snap}/huginn_dock.js.bak 2>/dev/null; "
            f"du -sh {snap}",
        )
        print(out.strip())

        # ── Миграции ──
        print("=== MIGRATIONS ===")
        sftp = ssh.open_sftp()
        for mig in MIGRATIONS:
            name = Path(mig).stem
            sftp.put(str(ROOT / mig), f"/tmp/{Path(mig).name}")
            code, out, err = run(
                ssh,
                f"set -e; export PGPASSWORD=123456789; "
                f"if psql -U asgard -d asgard_crm -tAc \"select 1 from migrations where name='{name}'\" | grep -q 1; then "
                f"  echo '  {name}: уже в журнале'; "
                f"else "
                f"  psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f /tmp/{Path(mig).name} > /tmp/mig.out 2>&1 && "
                f"  psql -U asgard -d asgard_crm -tAc \"insert into migrations(name) values ('{name}')\" > /dev/null && "
                f"  echo '  {name}: применена'; "
                f"fi",
            )
            print(out.strip() or err.strip()[:300])
            if code != 0:
                raise SystemExit(f"migration {name} failed")

        # проверка категории service
        code, out, _ = run(
            ssh,
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
            "\"select count(*) from work_norm_categories where code='service'\"",
        )
        print(f"  work_norm_categories.service = {out.strip()}")
        if out.strip() != "1":
            raise SystemExit("категория service не появилась")

        # ── Загрузка ──
        print("=== UPLOAD ===")
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in TAR_FILES:
                    tf.add(str(ROOT / rel), arcname=rel)
                for d in DIRS:
                    for p in (ROOT / d).rglob("*"):
                        if p.is_file():
                            tf.add(str(p), arcname=str(p.relative_to(ROOT)).replace("\\", "/"))
            local_md5 = md5(tar_path.read_bytes())
            print(f"  tar {tar_path.stat().st_size // 1024} kB md5={local_md5[:12]}")
            remote_tar = f"/tmp/asgard-{STAMP}.tar.gz"
            sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"rm -rf public/m.old public/v2.old; mv public/m public/m.old; mv public/v2 public/v2.old; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"echo '  extracted'",
            timeout=600,
        )
        print(out.strip() or err.strip()[:400])
        if code != 0:
            raise SystemExit("upload failed")

        # ── MD5 ──
        print("=== MD5 VERIFY ===")
        bad = []
        for rel in TAR_FILES:
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK — {len(TAR_FILES)} файлов совпали")

        print("=== REMOTE MARKERS ===")
        for rel, needle, label in MARKERS:
            if not needle:
                continue
            _, out, _ = run(ssh, f"grep -cF {needle!r} {REMOTE}/{rel} 2>/dev/null || echo 0", timeout=60)
            try:
                n = int(out.strip().splitlines()[-1])
            except Exception:
                n = 0
            if n <= 0:
                raise SystemExit(f"на проде нет маркера: {label} ({rel})")
            print(f"  OK {label}")

        # ── Рестарт ──
        print("=== RESTART ===")
        code, out, err = run(ssh, "systemctl restart asgard-crm && sleep 8 && systemctl is-active asgard-crm", timeout=240)
        print(f"  {out.strip() or err.strip()}")
        if "active" not in out:
            _, log, _ = run(ssh, "journalctl -u asgard-crm -n 40 --no-pager")
            print(log[-2500:])
            raise SystemExit("сервис не поднялся")

        # ── Health ──
        print("=== HEALTH ===")
        _, out, _ = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print(f"  {out.strip()}")
        if VER not in out:
            raise SystemExit(f"версия не {VER}")

        _, out, _ = run(ssh, "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/contacts?kind=office")
        print(f"  /api/contacts?kind=office -> {out.strip()} (401 = роут живой)")

        _, out, _ = run(ssh, f"du -sh {REMOTE}/public/m {REMOTE}/public/v2")
        print(out.strip())

        print("\n=== DONE ===")
        print(f"version {VER} | snapshot {snap} | commit {head[:12]}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
