#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Деплой правок норм и сметы на прод (код, без shell).

Что везём:
  • src/services/asgard-smeta.js   — role_code по названию роли
  • src/services/dv-classify.js    — откачка/перевозка/демонтаж
  • src/services/mimir-tender-stages.js — то же для конвейера анализа
  • public/assets/js/asgard_smeta.js — зеркало (гейт build_smeta_mirror)

Проверка кодировки ДО заливки: файлы должны быть валидным UTF-8 без
двойной перекодировки (класс D-142b). После заливки — рестарт сервиса
и проверка, что Node видит новый код.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
FILES = [
    "src/services/asgard-smeta.js",
    "src/services/dv-classify.js",
    "src/services/mimir-tender-stages.js",
    "public/assets/js/asgard_smeta.js",
    "public/assets/js/rp_review_modal.js",
    "public/assets/js/rp-tech-plan-ui.js",
    "public/assets/js/mimir_stages_ui.js",
    "public/assets/css/rp-review-modal.css",
]
REMOTE = "/var/www/asgard-crm"


def check_local(rel: str) -> bytes:
    data = (ROOT / rel).read_bytes()
    text = data.decode("utf-8", "replace")
    bad = text.count("\ufffd")
    moj = sum(text.count(ch) for ch in ("╨", "╤", "╥"))
    if bad or moj:
        raise SystemExit(f"{rel}: U+FFFD={bad}, mojibake={moj} — НЕ заливаю")
    return data


def main() -> int:
    payload = {rel: check_local(rel) for rel in FILES}
    print("кодировка локальных файлов: OK")
    for rel, data in payload.items():
        print(f"  {rel}: {len(data)} b")

    key = None
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25, banner_timeout=25, auth_timeout=25)

    # Бэкап на сервере перед заливкой.
    stamp = "$(date +%Y%m%d-%H%M%S)"
    _, out, _ = ssh.exec_command(
        f"mkdir -p /root/snapshots/code-{stamp} && cd {REMOTE} && "
        + " && ".join(f"cp --parents {rel} /root/snapshots/code-{stamp}/" for rel in FILES)
        + f" && echo бэкап: /root/snapshots/code-{stamp}", timeout=120)
    print(out.read().decode("utf-8", "replace").strip())

    with ssh.open_sftp() as sftp:
        for rel, data in payload.items():
            remote = f"{REMOTE}/{rel}"
            with sftp.open(remote, "wb") as f:
                f.write(data)
            print(f"  залито {rel}")

    # Проверка на сервере: размер и парсинг модуля.
    _, out, err = ssh.exec_command(
        f"cd {REMOTE} && "
        + " && ".join(f"node --check {rel}" for rel in FILES
                      if rel.endswith(".js") and rel != "public/assets/js/asgard_smeta.js")
        + " && node -e \"require('./src/services/asgard-smeta.js'); console.log('asgard-smeta OK')\""
        + " && node -e \"const c=require('./src/services/dv-classify.js');"
          "const r=c.classifyOne({name:'Откачка эмульсии из шахты',unit:'м3'});"
          "console.log('откачка ->', r && r.method_code);\""
        + " && grep -c 'исполнители, без мастеров' public/assets/js/rp_review_modal.js",
        timeout=120)
    print(out.read().decode("utf-8", "replace").strip())
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("STDERR:", e[:600])

    _, out, _ = ssh.exec_command("systemctl restart asgard-crm && sleep 4 && systemctl is-active asgard-crm", timeout=120)
    print("сервис:", out.read().decode("utf-8", "replace").strip())
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
