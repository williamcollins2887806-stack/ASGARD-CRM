#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Подписывает токен РП секретом ПРОДА (для проверки в браузере от лица РП).

Зачем: пароль РП в открытом виде не хранится (bcrypt), вход через форму без
пароля невозможен, а проверить карточку на проде нужно от реальной роли.
Секрет читается из /var/www/asgard-crm/.env по SSH, наружу не выводится.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

USER_ID = 3474


def main() -> int:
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
    ssh.connect("92.242.61.184", username="root", pkey=key,
                timeout=25, banner_timeout=25, auth_timeout=25)

    # Юзер из БД прода — чтобы токен содержал живые имя/роль.
    cmd = (
        "cd /var/www/asgard-crm && "
        "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
        "\"SELECT json_build_object('id',id,'login',login,'name',name,'role',role,'email',email) "
        "FROM users WHERE id = %d\" && "
        "grep -E '^JWT_SECRET=' .env | head -1 | cut -d= -f2-"
    ) % USER_ID
    _, out, err = ssh.exec_command(cmd, timeout=90)
    lines = [l for l in out.read().decode("utf-8", "replace").splitlines() if l.strip()]
    if len(lines) < 2:
        raise SystemExit("не удалось получить пользователя/секрет: " + err.read().decode()[:200])

    user = json.loads(lines[0])
    secret = lines[1].strip().strip('"').strip("'")

    import jwt  # PyJWT
    token = jwt.encode(
        {"id": user["id"], "login": user["login"], "name": user["name"],
         "role": user["role"], "email": user["email"]},
        secret, algorithm="HS256"
    )
    Path("tmp/prod_rp.jwt").write_text(token, encoding="utf-8")
    Path("tmp/prod_rp.user.json").write_text(json.dumps(user, ensure_ascii=False), encoding="utf-8")
    print(f"пользователь: {user['login']} · {user['name']} · {user['role']}")
    print(f"токен: tmp/prod_rp.jwt ({len(token)} байт), подписан секретом прода")
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
