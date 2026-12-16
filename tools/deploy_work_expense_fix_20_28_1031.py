#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1031: расходы по работам больше не теряются.

Аудит прода 06.12.2026 (два независимых агента + прямые запросы) нашёл:

  • 61 документ с объектом (38,02 млн ₽) не имел записи в work_expenses —
    деньги не попадали в себестоимость объектов;
  • ещё 59 документов были связаны legacy-ключом `source_id`, а 62 расхода —
    ключом `invoice:<id>` вместо канонического `doc_registry:<id>`;
  • works.cost_fact по 10 работам занижен на 38,97 млн ₽.

ТРИ КОРНЯ В КОДЕ:

 1. ДВА ФОРМАТА КЛЮЧА для одной связи. Оплата писала `invoice:<id>`
    (payment-invoices.js), Excel-импорт — `doc_registry:<id>`
    (doc-registry-excel.js). Поиск в ensureExpenseForDoc искал только
    `invoice:` → расход импорта не находился, создавался второй либо счёт
    оставался без связи. Теперь ищем ОБА варианта, дубли-проверка исключает оба.

 2. ТРИГГЕР cost_fact не слушал смену work_id (`... UPDATE OF amount`), поэтому
    перенос расхода на другой объект оставлял старый объект завышенным
    навсегда. Плюс обновлял только NEW.work_id. Миграция V548 переписывает
    функцию: пересчитывает ОБА объекта и срабатывает на любое изменение строки.

 3. КАТЕГОРИЯ РАСХОДА нарушала CHECK: `category='office'` не разрешена
    (допустимо cash/subcontract/per_diem/fot/materials/tickets/accommodation/
    transfer/other), а `subcategory='other'` недопустима при category='other'.
    Офисный счёт молча оставался без расхода — ошибка уходила в catch.
    Теперь office → 'other', subcategory = NULL для неё.

ДАННЫЕ УЖЕ ВОССТАНОВЛЕНЫ этим же деплоем (tools/restore_lost_work_expenses.js):
54 расхода созданы, 61 ключ нормализован, cost_fact пересчитан (расхождений 0).

Запуск: python tools/deploy_work_expense_fix_20_28_1031.py
"""
from __future__ import annotations

import hashlib
import io
import re
import sys
import tarfile
import time
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.1031"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

MIGRATION = "migrations/V548__work_cost_fact_trigger_fix.sql"

CORE = [
    MIGRATION,
    "src/routes/doc-registry.js",
    "tools/restore_lost_work_expenses.js",
    "tools/report_wrong_inn_links.js",
    "tests/work-expense-integrity.test.js",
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
    ("src/routes/doc-registry.js", "ANY($1::text[])", "поиск расхода по двум ключам"),
    ("src/routes/doc-registry.js", "doc_registry:${doc.id}", "канонический ключ"),
    ("src/routes/doc-registry.js", "? 'other'", "офис → other (CHECK)"),
    (MIGRATION, "AFTER INSERT OR UPDATE OR DELETE", "триггер на любое изменение"),
    (MIGRATION, "_old_id IS DISTINCT FROM _new_id", "пересчёт старого объекта"),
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


def run(ssh, cmd: str, timeout: int = 300):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    rc = o.channel.recv_exit_status()
    return rc, o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def check_files(paths):
    bad = []
    for rel in paths:
        p = ROOT / rel
        if not p.is_file():
            bad.append(f"{rel}: файла нет")
            continue
        raw = p.read_bytes()
        try:
            txt = raw.decode("utf-8")
        except UnicodeDecodeError as e:
            bad.append(f"{rel}: не UTF-8 ({e})")
            continue
        if "\ufffd" in txt:
            bad.append(f"{rel}: есть U+FFFD")
        if re.search(r"[╨╤╥][\u0400-\u04FF]", txt) or "тАФ" in txt:
            bad.append(f"{rel}: mojibake")
    if bad:
        raise SystemExit("SHELL_GUARD FAIL:\n  " + "\n  ".join(bad))
    print(f"  OK кодировка: {len(paths)} файлов")


def main():
    print(f"=== DEPLOY {VER} (расходы по работам не теряются) ===")
    check_files(CORE)

    for rel, needle, label in MARKERS:
        raw = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in raw:
            raise SystemExit(f"MARKER FAIL: {label} — нет '{needle}' в {rel}")
        print(f"  OK marker: {label}")

    files = []
    for rel in CORE:
        data = (ROOT / rel).read_bytes()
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
        snap = f"/root/snapshots/asgard-crm-pre-expenses-{STAMP}"
        run(ssh, f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE) + " 2>/dev/null")
        print("  snapshot:", snap)

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/expenses_{STAMP}.tgz"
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
        print(f"  OK md5: {len(files)} файлов")

        # Миграция: триггер + функция (идемпотентно).
        print("  migrate V548…")
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm "
            f"-v ON_ERROR_STOP=1 -f {MIGRATION}", timeout=180,
        )
        if rc != 0:
            raise SystemExit(f"migration failed: {err or out}")
        rc, out, err = run(
            ssh,
            "cd " + REMOTE + " && PGPASSWORD=123456789 psql -U asgard -d asgard_crm -Atc "
            "\"SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgname='trg_work_expenses_cost_fact'\"")
        trig = (out or "").strip()
        print("  trigger:", trig[:170])
        # Postgres нормализует порядок слов: «INSERT OR DELETE OR UPDATE» вместо
        # нашего «INSERT OR UPDATE OR DELETE». Проверяем по существу: все три
        # события есть и НЕТ узкого «OF amount».
        has_all = all(op in trig for op in ("INSERT", "UPDATE", "DELETE"))
        narrow = "UPDATE OF" in trig.upper()
        if not has_all or narrow:
            raise SystemExit(f"триггер не обновлён: {trig}")
        print("  OK триггер слушает INSERT/UPDATE/DELETE целиком")

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 5 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod returns not {VER}: {out}")

        # Проверка данных: потерь нет, cost_fact сходится.
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && node -e \""
            f"const {{Client}}=require('pg');const c=new Client({{host:'localhost',database:'asgard_crm',user:'asgard',password:'123456789'}});"
            f"(async()=>{{await c.connect();"
            f"const a=await c.query(\\\"WITH l AS (SELECT d.id FROM doc_registry d WHERE d.work_id IS NOT NULL AND d.deleted_at IS NULL AND d.amount_gross>0 AND COALESCE(d.dir,'')='in' AND NOT EXISTS (SELECT 1 FROM work_expenses we WHERE we.source_table='doc_registry' AND (we.source_key='doc_registry:'||d.id OR we.source_key='invoice:'||d.id OR we.source_id=d.id)) AND d.work_expense_id IS NULL) SELECT count(*)::int n FROM l\\\");"
            f"const b=await c.query(\\\"WITH agg AS (SELECT work_id,sum(amount) s FROM work_expenses WHERE work_id IS NOT NULL GROUP BY 1) SELECT count(*)::int n FROM agg JOIN works w ON w.id=agg.work_id WHERE abs(coalesce(w.cost_fact,0)-agg.s)>0.02\\\");"
            f"console.log('LOST='+a.rows[0].n+' FACTBAD='+b.rows[0].n);await c.end();}})();\"",
            timeout=120,
        )
        line = (out or "").strip().split("\n")[-1]
        print("  data:", line)
        if "LOST=0" not in line or "FACTBAD=0" not in line:
            raise SystemExit(f"данные не в порядке: {line}")
        print("  OK потерь нет, cost_fact сходится")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} work-expenses")


if __name__ == "__main__":
    main()
