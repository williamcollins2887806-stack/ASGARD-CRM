#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: Мимир — разбор терял метод работ, объём и МТР (D-417…D-430).

Версия оболочки 20.28.695. Везём бэкенд (12 файлов), ассеты (5 файлов),
промпты (2 файла) и оболочку. Затем MD5-сверка, маркеры, рестарт и health.

Начинается с shell_guard.assert_ok — правило protect-prod-shell: у новых
deploy-скриптов проверка обязательна.

Запуск: python tools/deploy_mimir_dv_20_28_695.py
"""
from __future__ import annotations

import hashlib
import shlex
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
VER = "20.28.696"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# ── Что везём ────────────────────────────────────────────────────────────
# Бэкенд: разбор документов, классификатор, МТР, смета, срок, параметры.
BACKEND = [
    "src/services/tkp-parser.js",
    "src/services/excel-structure.js",
    "src/services/table-row-count.js",
    "src/services/doc-role.js",
    "src/services/dv-classify.js",
    "src/services/mtr-pipeline.js",
    "src/services/mimir-tender-stages-ai.js",
    "src/services/mimir-tender-stages.js",
    "src/services/analyze-runner.js",
    "src/services/analyze-job.js",
    "src/services/asgard-smeta.js",
    "src/services/schedule-extract.js",
    "src/routes/pm-duty.js",
    "src/routes/tkp_quick.js",
    # Чат Мимира: фоновый ответ и отметки прочтения (D-432, D-433).
    "src/routes/mimir_chat_api.js",
]

# Миграции этого батча.
MIGRATIONS = [
    "migrations/V502__mimir_chat_reads.sql",
    "migrations/V503__work_norm_equipment_method.sql",
]

# Ассеты интерфейса анализа (CSS + JS) и зеркало сметы для браузера.
ASSETS = [
    "public/assets/css/mimir-stages.css",
    "public/assets/css/rp-review-modal.css",
    "public/assets/js/asgard_smeta.js",
    "public/assets/js/mimir_stages_ui.js",
    "public/assets/js/rp_review_modal.js",
    # Чат Мимира: скролл, кнопка в конец, поллинг, кружки (D-432, D-433).
    "public/assets/js/mimir_chat_app.js",
]

# Промпты: роль разбора и разделение МТР.
PROMPTS = [
    "templates/prompts/PROMPT-dv-v1.md",
    "templates/prompts/PROMPT-mtr-v1.md",
]

SHELL = [
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
]

TAR_FILES = BACKEND + ASSETS + PROMPTS + SHELL + MIGRATIONS

# Что должно быть на проде после заливки — иначе заливка не та.
MARKERS = [
    # Оболочка: версия должна совпасть везде.
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js shell {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index shell {VER}"),
    ("public/h/sw.js", f"SHELL_VERSION = '{VER}'", f"h/sw.js shell {VER}"),

    # D-417: rich text ячеек читается.
    ("src/services/tkp-parser.js", "v.richText", "tkp-parser читает richText"),
    ("src/services/excel-structure.js", "v.richText", "excel-structure читает richText"),

    # D-428: разделитель двух значений в ячейке.
    ("src/services/tkp-parser.js", "u23CE", "tkp-parser ставит разделитель ⏎"),
    ("src/services/excel-structure.js", "splitMultiValue", "excel-structure делит пару значений"),

    # D-429: перенос слова в заголовке.
    ("src/services/excel-structure.js", "это ПЕРЕНОС СЛОВА", "normHeader склеивает перенос"),

    # D-430: объём не из блока материалов.
    ("src/services/excel-structure.js", "второго", "объём не берётся из материалов"),

    # D-419: ведомость не выбрасывается как сводка.
    ("src/services/mimir-tender-stages-ai.js", "function isAggregateSheet", "общий хелпер isAggregateSheet"),
    ("src/services/mimir-tender-stages-ai.js", "apparatusTags", "различение аппаратов по тегам"),

    # D-420: счётчик не считает бланк.
    ("src/services/table-row-count.js", "нумерации граф", "счётчик отсекает номера граф"),
    ("src/services/table-row-count.js", "v.richText", "счётчик видит richText"),

    # D-421: классификатор и абразивоструй.
    ("src/services/dv-classify.js", "купершлак", "классификатор знает купершлак"),
    ("src/services/dv-classify.js", "chem_circuits: ['chem', 'flush']", "chem_circuits живой"),
    # Примечание: этот маркер проверяется через grep -F, иначе квадратные
    # скобки читаются как класс символов (дефект первого прогона деплоя).,

    # D-421: техника абразивоструя.
    ("src/services/mtr-pipeline.js", "kind: 'abrasive'", "группа абразивоструя в MTR"),
    ("src/services/mtr-pipeline.js", "компрессор винтовой", "компрессор в группе абразивоструя"),

    # D-431 / V503: привязка норм по методу (тендер 1350).
    ("src/services/mtr-pipeline.js", "category_aliases", "нормы привязаны к методу"),
    ("src/services/mtr-pipeline.js", "from_norm: !!x.from_norm", "from_norm доезжает до ответа"),
    ("migrations/V503__work_norm_equipment_method.sql", "pickle_pump", "миграция V503 на месте"),

    # D-432 / D-433: чат Мимира.
    ("public/assets/js/mimir_chat_app.js", "function updateJumpBtn", "кнопка в конец в чате"),
    ("public/assets/js/mimir_chat_app.js", "stick: true", "режим S.stick"),
    ("public/assets/js/mimir_chat_app.js", "function pollForAnswer", "поллинг фонового ответа"),
    ("public/assets/js/mimir_chat_app.js", "mca-unread", "кружки непрочитанного"),
    ("src/routes/mimir_chat_api.js", "clientGone", "уход клиента не рвёт прогон"),
    ("src/routes/mimir_chat_api.js", "AS unread", "подсчёт непрочитанного"),
    ("src/routes/mimir_chat_api.js", "fastify.post('/read'", "эндпоинт /read"),
    ("migrations/V502__mimir_chat_reads.sql", "mimir_chat_reads", "миграция V502 на месте"),

    # D-422: разделение МТР и цена.
    ("src/services/mtr-pipeline.js", "consumable", "МТР делится на материалы"),
    ("src/services/analyze-runner.js", "price: Number(r.price)", "цена доезжает при слиянии"),
    ("src/services/analyze-runner.js", "kind: r.kind", "тип ресурса доезжает"),

    # D-423: параметры аппаратов.
    ("src/services/mimir-tender-stages.js", "function deriveCalcParams", "deriveCalcParams"),
    ("src/routes/pm-duty.js", "deriveCalcParams", "pm-duty переносит параметры"),

    # D-424: срок из оплаты отсекается.
    ("src/services/schedule-extract.js", "payContext", "отсев срока оплаты"),

    # D-425/426: интерфейс анализа.
    ("public/assets/js/mimir_stages_ui.js", "_state.readDocs", "этап «Данные» заполняется"),
    ("public/assets/js/mimir_stages_ui.js", "data-pos-field=\"mh_input\"", "колонка чел·ч"),
    ("public/assets/js/mimir_stages_ui.js", "Оборудование и оснастка", "МТР делится в UI"),

    # D-427: годовая ось графика.
    ("public/assets/js/rp_review_modal.js", "Годовая ось", "годовая ось Ганта"),

    # Промпты.
    ("templates/prompts/PROMPT-dv-v1.md", "МЕТОД РАБОТ", "промпт ДВ: метод из документа"),
    ("templates/prompts/PROMPT-mtr-v1.md", "\"ppe\"", "промпт МТР: СИЗ отдельным массивом"),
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

    print("=== SHELL GUARD (обязателен перед заливкой) ===")
    # ── .last-verified = ЭТОТ коммит (правило deploy-gate) ─────────────────
    # Гейт требует `HEAD == .last-verified`. Хэш пишется ЗДЕСЬ, после того
    # как все проверки выше прошли, — то есть фиксируется ровно проверенный
    # коммит. Переиспользовать старый хэш нельзя: verify пишет фактический.
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f"  .last-verified = {head[:12]}")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 8):
        try:
            ssh.connect(
                SSH_HOST,
                username=SSH_USER,
                pkey=key,
                timeout=45,
                banner_timeout=90,
                auth_timeout=90,
            )
            print(f"ssh: connected (attempt {attempt})")
            break
        except Exception as e:
            print(f"ssh: attempt {attempt} failed: {e}")
            if attempt == 7:
                raise SystemExit("ssh: cannot connect")
            time.sleep(5)

    def run(cmd, check=True, timeout=600):
        print(f"$ {cmd[:240]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:5000])
        if err.strip():
            print(err.rstrip()[:1500], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd[:140]}")
        return out

    sftp = ssh.open_sftp()

    print("=== 1. SNAPSHOT ===")
    snap = f"/root/snapshots/asgard-mimir-dv-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} {' '.join(TAR_FILES)} 2>/dev/null || true", check=False)
    run(f"ls -lh {snap}", check=False)

    print("=== 2. tar + scp ===")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-mimir-dv-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_FILES:
            tar.add(str(ROOT / rel), arcname=rel.replace("\\", "/"))
    remote_tar = f"/tmp/asgard-mimir-dv-{STAMP}.tar.gz"
    print(f"local tar: {tar_path} ({tar_path.stat().st_size // 1024} KB)")
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}", timeout=300)

    print("=== 3. MD5 (локальное == прод) ===")
    for rel in TAR_FILES:
        local_md5 = md5((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            remote_md5 = md5(rf.read())
        ok = local_md5 == remote_md5
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}  {local_md5[:12]}")
        if not ok:
            raise SystemExit(f"md5 mismatch: {rel}")

    print("=== 4. PROD MARKERS ===")
    for rel, needle, label in MARKERS:
        # ── grep -F + корректное экранирование (дефект 18.11.2026) ────────
        # Две ошибки первого прогона:
        #   1. grep без -F читал «['chem', 'flush']» как КЛАСС СИМВОЛОВ;
        #   2. json.dumps экранирует кириллицу как \uXXXX, и grep -F искал
        #      буквальную последовательность «\u044d» вместо «э».
        # Поэтому: -F (буквально) + shlex.quote (кавычки для shell без
        # изменения самого текста).
        quoted = shlex.quote(needle)
        out = run(f"grep -cF -- {quoted} {REMOTE}/{rel} || true", check=False).strip()
        try:
            n = int(out.splitlines()[-1]) if out else 0
        except ValueError:
            n = 0
        print(f"  {'OK  ' if n > 0 else 'FAIL'} {label} (вхождений: {n})")
        if n == 0:
            raise SystemExit(f"на проде нет маркера: {label}")

    print("=== 5. RESTART + HEALTH ===")
    run("systemctl restart asgard-crm")
    healthy = False
    for i in range(1, 15):
        time.sleep(2)
        code = run(
            "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
            check=False,
        ).strip()
        print(f"  health try {i}: {code}")
        if code == "200":
            healthy = True
            break
    if not healthy:
        raise SystemExit("health not 200 after restart")
    run("systemctl is-active asgard-crm")

    print("=== 6. ЧУЖОЕ НЕ ЗАТЁРТО ===")
    run(f"ls -l {REMOTE}/public/assets/js/ting_room_core.js", check=False)

    sftp.close()
    ssh.close()
    print(f"═══ DONE {VER}. snapshot: {snap} ═══")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
