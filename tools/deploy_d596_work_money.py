#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-596 (28.12.2026): карточка работы #424 «НЗНП» — деньги, НДС договора, ДС.

Что сделано:
  1. План поступлений: факт оплаты по этапам (V587: work_receipt_plans.paid_amount/paid_date),
     PATCH /api/works/:id/receipt-plans/:planId/pay, сводка «договор / получено / осталось»
     в карточке работы (ванила, pm_works.js).
  2. Фин-отчёт (work_report.js): «Оплата заказчиком» берёт деньги из карточки работы
     (аванс + оплаченные этапы), а не только из incomes; таблица плана поступлений
     со сроками и статусами; финансовый блок получает received / due_to_customer /
     receipt_plans / payments по этапам.
  3. Синхронизация (inflow-schedule.js syncWorkFinanceFromDocs): не затирает ручной
     аванс/остаток нулём при отсутствии счетов/актов; учитывает оплату этапов.
  4. НДС договора: поле «НДС договора, %» в карточке работы (works.vat_pct) и в форме
     договора реестра (контракты уже имели vat_pct, но форма его не показывала и не
     сохраняла); карточка работы показывает НДС привязанного договора; подсказка
     «без НДС / НДС / с НДС» у стоимости договора.
  5. Доп. соглашения: блок «Доп. соглашения» в карточке работы (список, сумма/НДС,
     создание и правка через /api/works/addendum и PUT /api/works/:id);
     GET /api/works/:id/addenda. ДС наследует contract_id родителя.
  6. contracts.js: список договоров отдаёт vat_pct; карточка договора показывает
     НДС и работы/ДС с НДС и пометкой ДС.

Миграция V587 применена на проде (paid_amount, paid_date).
Запуск: python tools/deploy_d596_work_money.py --i-acknowledge-write
"""
import hashlib
import sys
import tarfile
import tempfile
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import shell_guard  # noqa: E402
import paramiko

VER = "20.28.1166"
SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/routes/works.js",
    "src/routes/contracts.js",
    "src/services/inflow-schedule.js",
    "public/assets/js/pm_works.js",
    "public/assets/js/work_report.js",
    "public/assets/js/contracts.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/game/oil-asgard/index.html",
    "public/m/game/oil-asgard/index.html",
]

MARKERS = [
    ("src/routes/works.js", "receipt-plans/:planId/pay", "D-596: роут оплаты этапа"),
    ("src/routes/works.js", "/:id/addenda", "D-596: роут ДС"),
    ("src/routes/works.js", "V587: фактические поступления из карточки работы", "D-596: фин-отчёт"),
    ("src/services/inflow-schedule.js", "V587: не затирать ручной аванс", "D-596: sync-finance"),
    ("public/assets/js/pm_works.js", "w_addenda_section", "D-596: блок ДС"),
    ("public/assets/js/pm_works.js", "w_receipt_summary", "D-596: сводка плана"),
    ("public/assets/js/work_report.js", "План поступлений", "D-596: план в отчёте"),
    ("public/assets/js/contracts.js", "НДС договора, %", "D-596: НДС в форме договора"),
    ("public/index.html", "20.28.1166", "D-596: shell 1166"),
    ("public/sw.js", "SHELL_VERSION = '20.28.1166'", "D-596: sw 1166"),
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
        text = blobs[rel].decode("utf-8", "replace")
        if needle not in text:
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

    snap = f"/root/snapshots/asgard-crm-pre-d596-{STAMP}.tgz"
    files_str = " ".join(FILES)
    run(f"mkdir -p /root/snapshots && tar -czf {snap} -C {REMOTE} {files_str} && ls -la {snap} | tail -1")
    print(f"snapshot: {snap}")

    stage = Path(tempfile.mkdtemp(prefix="d596-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])
    tar_path = Path(tempfile.gettempdir()) / f"d596-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/d596-{STAMP}.tar.gz"
        sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")
    run("chown www-data:www-data " + " ".join(f"{REMOTE}/{r}" for r in FILES) + " 2>/dev/null || true")

    bad = []
    for rel in FILES:
        _, o, _ = ssh.exec_command(f"md5sum {REMOTE}/{rel}", timeout=30)
        got = o.read().decode("utf-8", "replace").strip().split()[0]
        if got != md5(blobs[rel]):
            bad.append((rel, got, md5(blobs[rel])))
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")
    print(f"  OK md5 {len(FILES)} files")

    run("node --check " + f"{REMOTE}/src/routes/works.js && node --check {REMOTE}/src/routes/contracts.js && node --check {REMOTE}/src/services/inflow-schedule.js && node --check {REMOTE}/public/assets/js/pm_works.js && node --check {REMOTE}/public/assets/js/work_report.js && node --check {REMOTE}/public/assets/js/contracts.js && echo js-syntax-ok")

    run("systemctl restart asgard-crm && sleep 6 && systemctl is-active asgard-crm")
    run("curl -fsS -o /dev/null -w 'health=%{http_code}\\n' http://127.0.0.1:3000/api/health || curl -fsS -o /dev/null -w 'health=%{http_code}\\n' http://127.0.0.1:3001/api/health || true")

    print("=== DEPLOY OK ===", VER)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
