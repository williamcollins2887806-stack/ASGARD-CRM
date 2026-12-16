#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1019: косметика модалки «Согласование счетов».

Найдено по скриншоту заказчика (03.12.2026):

  1. ГЛАВНОЕ. `.pbm__layout` имеет `display:grid`, который перебивал атрибут
     `hidden` — над надписью «Пока нет ни одного счёта» висела пустая полоса
     «Счета в работе · 0». Добавлено `.pbm [hidden] { display:none !important }`.
  2. Зона загрузки. app.css (`label { display:block; margin-bottom:6px;
     text-transform:uppercase }`) подключается ПОСЛЕ этого файла и при равной
     специфичности перебивал наш `flex`: иконка и текст вставали друг под друга,
     «Добавить счета» печаталось КАПСОМ. Лечение — `label.pbm-drop` +
     `!important` на display/transform/margin.
  3. Пустое состояние: иконка-документ и ссылка «выберите вручную» вместо
     серого прямоугольника с текстом.
  4. Подвал: итог/подсказка/кнопки выровнены по одной линии; «0,00 ₽» приглушён.
  5. «Мои черновики» без черновиков не манит акцентом (is-quiet-empty).

Запуск: python tools/deploy_d544ui_20_28_1019.py
"""
from __future__ import annotations

import hashlib
import io
import sys
import tarfile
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
VER = "20.28.1019"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "public/assets/css/procurement-batch.css",
    "public/assets/js/procurement-batch.js",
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
    ("public/assets/css/procurement-batch.css", "label.pbm-drop", "css: drop is flex"),
    ("public/assets/css/procurement-batch.css", ".pbm [hidden]", "css: hidden works"),
    ("public/assets/css/procurement-batch.css", ".pbm__empty-ico", "css: empty state"),
    ("public/assets/js/procurement-batch.js", "pbm-empty-pick", "ui: pick file link"),
    ("public/assets/js/procurement-batch.js", "is-zero", "ui: zero total muted"),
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


def run(ssh, cmd: str, timeout: int = 240):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    rc = o.channel.recv_exit_status()
    return rc, o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def main():
    shell_guard.assert_ok(expect_version=VER)
    for rel, needle, label in MARKERS:
        raw = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in raw:
            raise SystemExit(f"MARKER FAIL: {label} - missing '{needle}' in {rel}")
        print(f"  OK marker: {label}")

    files = []
    for rel in CORE:
        p = ROOT / rel
        if not p.is_file():
            raise SystemExit(f"missing: {rel}")
        data = p.read_bytes()
        files.append((rel, data, md5(data)))
        print(f"  pack {rel}  md5={md5(data)[:10]}  {len(data)}b")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for rel, data, _h in files:
            info = tarfile.TarInfo(name=rel)
            info.size = len(data)
            info.mtime = time.time()
            tar.addfile(info, io.BytesIO(data))
    payload = buf.getvalue()

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-ui-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print(out.strip() or err.strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/ui_{STAMP}.tgz"
        with sftp.file(remote_tar, "wb") as f:
            f.write(payload)
        sftp.close()

        rc, out, err = run(ssh, f"cd {REMOTE} && tar xzf {remote_tar} && rm -f {remote_tar}")
        if rc != 0:
            raise SystemExit(f"extract fail: {err or out}")
        print("  extracted")

        for rel, _data, h in files:
            rc, out, err = run(ssh, f"md5sum {REMOTE}/{rel}")
            remote_h = (out.split() or [""])[0]
            if remote_h != h:
                raise SystemExit(f"MD5 mismatch {rel}: local={h} remote={remote_h}")
            print(f"  OK md5 {rel}")

        # Проверка на проде: критичные правила реально в отданном CSS.
        rc, out, err = run(
            ssh,
            f"grep -c 'label.pbm-drop' {REMOTE}/public/assets/css/procurement-batch.css")
        if (out or "0").strip() in ("", "0"):
            raise SystemExit("prod CSS has no label.pbm-drop rule")
        print(f"  OK prod: label.pbm-drop x{(out or '').strip()}")

        rc, out, err = run(
            ssh,
            f"grep -cF '.pbm [hidden]' {REMOTE}/public/assets/css/procurement-batch.css")
        if (out or "0").strip() in ("", "0"):
            raise SystemExit("prod CSS has no [hidden] fix")
        print(f"  OK prod: [hidden] fix x{(out or '').strip()}")

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 3 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active after restart")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod returns not {VER}: {out}")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} UI")


if __name__ == "__main__":
    main()
