#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-598 (28.12.2026): план поступлений — НДС этапа, просрочка плана, ДС в остатке.

Миграция V588 применена на проде: work_receipt_plans.vat_pct (NULL = ставка работы,
0 = без НДС, 20/22 = своя). Сумма этапа amount — ВСЕГДА С НДС.

Код:
  - src/services/receipt-plans.js (новый) — единый расчёт НДС этапа, статусов, сводки
    «договор + ДС / получено / осталось / просрочено / не разложено»;
  - src/routes/works.js — GET/PUT/PATCH receipt-plans и financial-summary через сервис,
    vat_pct работы без подмены дефолтом (0 = без НДС), ДС в дебиторке, наследование 0 %;
  - src/services/inflow-schedule.js — просроченный плановый этап → status_ui='overdue'
    (попадает в KPI «Просрочено»), НДС этапа в item (vat_pct/vat_amount/amount_net);
  - public/assets/js/pm_works.js — колонка «НДС, %» и подсказка «в т.ч. НДС» в этапах,
    сводка 4 плитки (договор+ДС / получено / осталось с НДС / просрочено);
  - public/assets/js/work_report.js — план поступлений с НДС и остатком, Excel-лист «Оплата»;
  - public/assets/js/billing_inflow.js — просрочка важнее «предв.», НДС этапа в карточке,
    исправлен data-id плановых строк в календаре/дне.
  - Оболочка 20.28.1167.

Запуск: python tools/deploy_d598_plan_vat.py --i-acknowledge-write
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

VER = "20.28.1167"
SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/services/receipt-plans.js",
    "src/services/inflow-schedule.js",
    "src/routes/works.js",
    "public/assets/js/pm_works.js",
    "public/assets/js/work_report.js",
    "public/assets/js/billing_inflow.js",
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
    ("src/services/receipt-plans.js", "effectiveVatPct", "D-598: сервис НДС этапов"),
    ("src/routes/works.js", "receiptPlansSvc.mapPlan", "D-598: карточка/отчёт через сервис"),
    ("src/services/inflow-schedule.js", "planStatusUi", "D-598: просрочка плановых этапов"),
    ("public/assets/js/pm_works.js", "wrp-vat", "D-598: колонка НДС этапа"),
    ("public/assets/js/work_report.js", "plans_left_vat", "D-598: НДС в отчёте"),
    ("public/assets/js/billing_inflow.js", "vat_amount", "D-598: НДС в графике"),
    ("public/index.html", "20.28.1167", "D-598: shell 1167"),
    ("public/sw.js", "SHELL_VERSION = '20.28.1167'", "D-598: sw 1167"),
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
        blob = p.read_bytes()
        if not blob or b"\xef\xbf\xbd" in blob:
            raise SystemExit(f"bad blob: {rel}")
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        if needle not in blobs[rel].decode("utf-8", "replace"):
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
            print(out.rstrip()[:2000])
        if err.strip():
            print(err.rstrip()[:1200], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd}")
        return out

    snap = f"/root/snapshots/asgard-crm-pre-d598-{STAMP}.tgz"
    # Нового файла на проде ещё нет — снимаем только то, что существует.
    run(f"mkdir -p /root/snapshots && tar -czf {snap} --ignore-failed-read -C {REMOTE} " + " ".join(FILES) + f" ; ls -la {snap} | tail -1")
    print(f"snapshot: {snap}")

    stage = Path(tempfile.mkdtemp(prefix="d598-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])
    tar_path = Path(tempfile.gettempdir()) / f"d598-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/d598-{STAMP}.tar.gz"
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

    run(f"node --check {REMOTE}/src/services/receipt-plans.js && node --check {REMOTE}/src/services/inflow-schedule.js && node --check {REMOTE}/src/routes/works.js && node --check {REMOTE}/public/assets/js/pm_works.js && node --check {REMOTE}/public/assets/js/work_report.js && node --check {REMOTE}/public/assets/js/billing_inflow.js && echo js-syntax-ok")
    run("systemctl restart asgard-crm && sleep 6 && systemctl is-active asgard-crm")
    run("curl -fsS -o /dev/null -w 'health=%{http_code}\\n' http://127.0.0.1:3000/api/health")

    print("=== DEPLOY OK (D-598) ===", VER)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
