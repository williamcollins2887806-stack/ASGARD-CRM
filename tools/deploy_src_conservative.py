#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Консервативная выкатка серверного кода: только расходящиеся файлы src/.

Почему не полный сайт:
  * мои правки СКУД (skud-xls/skud-people/office-attendance/office_schedule/
    office-schedule.css) и оболочка 20.28.590 уже на проде с ТЕМИ ЖЕ md5 —
    заливать нечего, они совпадают побайтово;
  * public/assets/js/ting_room_core.js на проде НОВЕЕ локального и имеет
    разобранные прод-уникальные строки (ASSET-PROD-DIFF-ACK.json) — его
    трогать нельзя;
  * в этом же рабочем каталоге параллельно работает другая сессия
    (HEAD менялся с 2c37a143 на d39cbac3 за 20 минут) — полный public/ везти
    нельзя, иначе затрём её правки.

Что делаем:
  0. snapshot прод-файлов;
  1. проверяем, что прод-уникальные файлы на месте (иначе aborts);
  2. tar только расходящихся файлов src/ + новых модулей протоколов;
  3. md5-сверка каждого файла;
  4. node --check каждого изменённого .js;
  5. restart + health-wait;
  6. журнал выкатки в tests/reports/DEPLOY-<stamp>.md.
"""
from __future__ import annotations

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
import paramiko  # noqa: E402
import shell_guard  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# Расходящиеся файлы src/ (по manifest-дифу) + новые модули протоколов.
FILES = [
    "src/index.js",
    "src/pbx/dial-engine.js",
    "src/routes/client-errors.js",
    "src/routes/thing.js",
    "src/prompts/protocol-prompt.js",
    "src/routes/protocols.js",
    "src/services/protocol-docx.js",
    "src/services/protocol-draft.js",
    "src/services/protocol-extract.js",
    "src/services/protocol-structure.js",
]

# Файлы, которые ЗАПРЕЩЕНО трогать этой выкаткой: прод новее / нет в git.
PROTECTED = [
    "src/services/pm-duty.js",
    "src/services/_t_report.js",
    "public/assets/js/ting_room_core.js",
    "public/personal_kanban.js",
    "public/assets/js/huginn_dock.css",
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


def md5b(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def main() -> int:
    missing_local = [f for f in FILES if not (ROOT / f).is_file()]
    if missing_local:
        raise SystemExit("нет локально: " + ", ".join(missing_local))

    shell_guard.assert_ok(expect_version=None, deploy_gate=False)
    print("[0/6] shell_guard OK (без deploy-gate: оболочку не везём)")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 8):
        try:
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45,
                        banner_timeout=90, auth_timeout=90)
            print(f"ssh: connected (attempt {attempt})")
            break
        except Exception as e:
            print(f"ssh: attempt {attempt} failed: {e}")
            if attempt == 7:
                raise SystemExit("ssh: cannot connect")
            time.sleep(5)

    def run(cmd, check=True, timeout=600):
        print(f"$ {cmd[:250]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:6000])
        if err.strip():
            print(err.rstrip()[:2000], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd[:140]}")
        return out

    sftp = ssh.open_sftp()

    print("\n[1/6] прод-уникальные файлы на месте?")
    for rel in PROTECTED:
        try:
            st = sftp.stat(f"{REMOTE}/{rel}")
            print(f"  OK  {rel} ({st.st_size} B)")
        except IOError:
            raise SystemExit(f"ABORT: пропал прод-уникальный файл {rel}")

    print(f"\n[2/6] snapshot → /root/snapshots/asgard-src-{STAMP}.tgz")
    snap = f"/root/snapshots/asgard-src-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} {' '.join(FILES)} 2>/dev/null || true", check=False)
    run(f"ls -lh {snap}", check=False)

    print("\n[3/6] tar + scp")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-src-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(str(ROOT / rel), arcname=rel.replace("\\", "/"))
    remote_tar = f"/tmp/asgard-src-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")

    print("\n[4/6] md5-сверка")
    bad = []
    for rel in FILES:
        local_md5 = md5b((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            remote_md5 = md5b(rf.read())
        ok = local_md5 == remote_md5
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}")
        if not ok:
            bad.append(rel)
    if bad:
        raise SystemExit("md5 mismatch: " + ", ".join(bad))

    print("\n[5/6] node --check")
    run("cd " + REMOTE + " && for f in " + " ".join(FILES) + "; do node --check \"$f\" || exit 1; done && echo SYNTAX_OK")

    print("\n[6/6] restart + health")
    run("systemctl restart asgard-crm")
    healthy = False
    for i in range(1, 16):
        time.sleep(2)
        code = run("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
                   check=False).strip()
        print(f"  health try {i}: {code}")
        if code == "200":
            healthy = True
            break
    run("systemctl is-active asgard-crm")
    if not healthy:
        raise SystemExit("ABORT: health не 200 — откат: " + snap)

    print("\n=== чужое не тронуто: контрольный md5 ===")
    for rel in PROTECTED:
        run(f"md5sum {REMOTE}/{rel} | cut -c1-12")

    sftp.close()
    ssh.close()

    report = ROOT / "tests" / "reports" / f"DEPLOY-SRC-{STAMP}.md"
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(
        f"# Выкатка серверного кода {STAMP}\n\n"
        f"Файлов: {len(FILES)}\n\n"
        + "\n".join(f"- `{f}`" for f in FILES)
        + f"\n\nSnapshot: `{snap}`\n"
        + f"Оболочка не менялась (SKUD-оболочка уже была на проде с теми же md5).\n"
        + "`ting_room_core.js`, `pm-duty.js`, `_t_report.js` не тронуты.\n",
        encoding="utf-8")
    print(f"\n═══ DONE. snapshot: {snap} ═══")
    print(f"отчёт: {report}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
