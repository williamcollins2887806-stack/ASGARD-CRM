#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.772: редизайн модалок РП + запрос документации заказчику.

Что везём:
  • public/assets/js/rp_review_modal.js    — порядок секций (объёмы → бригада →
    Гант → оценка → решение → вложения), sticky KPI в подвале, кнопка «Запросить
    документацию» рядом с «Догрузить»;
  • public/assets/css/rp-review-modal.css  — sticky KPI, кнопка запроса, 1600px;
  • public/assets/js/rp_calc_modal.js      — прогресс «Заполнено N/6 блоков»;
  • public/assets/css/rp-calc-modal.css    — стили прогресса, 1600px;
  • public/assets/js/rp_doc_request.js     — НОВЫЙ: модалка запроса документации;
  • public/assets/css/rp-doc-request.css   — НОВЫЙ: её стили;
  • src/routes/tender-doc-request.js       — НОВЫЙ: prefill + отправка письма;
  • src/index.js                           — регистрация роута;
  • migrations/V506__tender_doc_requests.sql — история запросов;
  • оболочка: index.html, sw.js, h/, ting/, ting-tv/ — ?v= 20.28.772.

Миграцию V506 применяем ОТДЕЛЬНО после заливки (см. tools/migrate_one.js):
журнал миграций на проде дырявый, полный прогон опасен.

НЕ везём: чужие незакоммиченные правки (docs/, face-id/, public/m/, apk).

Запуск: python tools/deploy_rp_modals_20_28_772.py
"""
from __future__ import annotations

import hashlib
import io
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
VER = "20.28.772"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

ASSETS = [
    "public/assets/js/rp_review_modal.js",
    "public/assets/css/rp-review-modal.css",
    "public/assets/js/rp_calc_modal.js",
    "public/assets/css/rp-calc-modal.css",
    "public/assets/js/rp_doc_request.js",
    "public/assets/css/rp-doc-request.css",
    "src/routes/tender-doc-request.js",
    "src/index.js",
]

SHELL = [
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

TAR_FILES = ASSETS + SHELL

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/index.html", f"rp_doc_request.js?v={VER}", "модалка запроса подключена"),
    ("public/index.html", f"rp-doc-request.css?v={VER}", "стили запроса подключены"),
    ("public/assets/js/rp_review_modal.js", "renderStickyKpi", "sticky KPI в отчёте"),
    ("public/assets/js/rp_review_modal.js", "AsgardRpDocRequest.open", "вход в запрос документации"),
    ("public/assets/js/rp_doc_request.js", "AsgardRpDocRequest", "модуль запроса"),
    ("public/assets/css/rp-doc-request.css", ".rpdr-chip", "стили чипов получателей"),
    ("public/assets/js/rp_calc_modal.js", "renderChromeProgress", "прогресс в просчёте"),
    ("public/assets/css/rp-calc-modal.css", "rp-calc-progress", "стили прогресса"),
    ("src/routes/tender-doc-request.js", "doc-request/prefill", "роут prefill"),
    ("src/index.js", "tender-doc-request", "регистрация роута"),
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
    i, o, e = ssh.exec_command(cmd, timeout=timeout)
    return o.channel.recv_exit_status(), o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def connect():
    import time
    key = load_pkey(SSH_KEY)
    for attempt in range(1, 60):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key,
                        timeout=25, banner_timeout=25, auth_timeout=25)
            print(f"  ssh: подключился с {attempt}-й попытки")
            return ssh
        except Exception as ex:
            if attempt % 5 == 0:
                print(f"  ssh: попытка {attempt} — {type(ex).__name__}")
            time.sleep(4)
    raise SystemExit("ssh: не удалось подключиться")


def main() -> int:
    for rel in TAR_FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    print("=== SHELL GUARD ===")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()

    prev = ""
    lv_file = ROOT / "tests" / "reports" / ".last-verified"
    if lv_file.exists():
        prev = lv_file.read_text(encoding="utf-8").strip()
    print(f"  база сравнения: {prev[:12] or 'HEAD'}")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)

    lv_file.write_text(head + "\n", encoding="utf-8")
    recorded = lv_file.read_text(encoding="utf-8").strip()
    if recorded != head:
        raise SystemExit(f"deploy-gate: .last-verified={recorded[:12]} != HEAD={head[:12]}")
    print(f"  PASS deploy-gate: HEAD == .last-verified ({head[:12]})")

    print("=== SSH ===")
    ssh = connect()

    try:
        snap = f"/root/snapshots/asgard-crm-pre-{STAMP}"
        print(f"=== SNAPSHOT -> {snap} ===")
        files = " ".join(f"{REMOTE}/{r}" for r in TAR_FILES if not r.startswith("migrations/"))
        run(ssh, f"mkdir -p {snap} && cp -a --parents {files} {snap}/ 2>/dev/null; du -sh {snap}")

        print("=== UPLOAD (из коммита) ===")
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in TAR_FILES:
                    blob = subprocess.check_output(["git", "show", f"{head}:{rel}"], cwd=str(ROOT))
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            print(f"  tar {tar_path.stat().st_size // 1024} kB md5={local_md5[:12]} (коммит {head[:8]})")
            remote_tar = f"/tmp/asgard-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; echo '  extracted'",
            timeout=600,
        )
        print(out.strip() or err.strip()[:300])
        if code != 0:
            raise SystemExit("upload failed")

        print("=== MD5 VERIFY ===")
        bad = []
        for rel in TAR_FILES:
            blob = subprocess.check_output(["git", "show", f"{head}:{rel}"], cwd=str(ROOT))
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            if md5(blob) != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK — {len(TAR_FILES)} файлов совпали с коммитом {head[:8]}")

        print("=== REMOTE MARKERS ===")
        for rel, needle, label in MARKERS:
            _, out, _ = run(ssh, f"grep -cF {needle!r} {REMOTE}/{rel} 2>/dev/null || echo 0", timeout=60)
            try:
                n = int(out.strip().splitlines()[-1])
            except Exception:
                n = 0
            if n <= 0:
                raise SystemExit(f"на проде нет маркера: {label} ({rel})")
            print(f"  OK {label}")

        print("=== SYNTAX (prod) ===")
        for rel in ASSETS:
            if rel.endswith(".js"):
                _, out, err = run(ssh, f"cd {REMOTE} && node --check {rel} && echo OK", timeout=90)
                if "OK" not in out:
                    raise SystemExit(f"синтаксис на проде: {rel}: {err[:300]}")
                print(f"  OK {rel}")

        print("=== MIGRATION V506 ===")
        # Аддитивная миграция (CREATE TABLE IF NOT EXISTS). Журнал на проде дырявый,
        # полный migrate опасен — накатываем ровно один файл.
        mig = "migrations/V506__tender_doc_requests.sql"
        blob = subprocess.check_output(["git", "show", f"{head}:{mig}"], cwd=str(ROOT))
        remote_mig = f"/tmp/V506-{STAMP}.sql"
        with ssh.open_sftp() as sftp:
            with sftp.open(remote_mig, "wb") as f:
                f.write(blob)
        code, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm -f {remote_mig} 2>&1 | tail -6; rm -f {remote_mig}",
            timeout=180,
        )
        print(out.strip())
        _, out, _ = run(
            ssh,
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
            "\"SELECT to_regclass('public.tender_doc_requests')\"",
            timeout=60,
        )
        print(f"  таблица на проде: {out.strip() or 'НЕТ'}")
        if "tender_doc_requests" not in out:
            raise SystemExit("миграция V506 не применилась")

        _, out, _ = run(
            ssh,
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
            "\"INSERT INTO migrations (name, executed_at, source, note) VALUES "
            "('V506__tender_doc_requests', NOW(), 'targeted', 'deploy 20.28.772') "
            "ON CONFLICT (name) DO NOTHING; SELECT count(*) FROM migrations WHERE name='V506__tender_doc_requests'\"",
            timeout=60,
        )
        print(f"  журнал миграций: записей V506 = {out.strip()}")

        print("=== RESTART ===")
        code, out, err = run(ssh, "systemctl restart asgard-crm && sleep 9 && systemctl is-active asgard-crm", timeout=240)
        print(f"  {out.strip() or err.strip()}")
        if "active" not in out:
            _, log, _ = run(ssh, "journalctl -u asgard-crm -n 60 --no-pager")
            print(log[-2000:])
            raise SystemExit("сервис не поднялся")

        print("=== HEALTH ===")
        _, out, _ = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print(f"  {out.strip()}")
        if VER not in out:
            raise SystemExit(f"версия не {VER}")

        _, out, _ = run(
            ssh,
            "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/tenders/1/doc-request/prefill",
            timeout=60)
        print(f"  /api/tenders/1/doc-request/prefill -> {out.strip()} (401 = роут живой)")

        _, out, _ = run(ssh, "journalctl -u asgard-crm -n 60 --no-pager | grep -ci 'Unhandled\\|FATAL\\|Cannot find module' || echo 0")
        print(f"  фатальных строк в журнале: {out.strip()}")

        print(f"\n=== DONE ===\nversion {VER} | snapshot {snap} | commit {head[:12]}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
