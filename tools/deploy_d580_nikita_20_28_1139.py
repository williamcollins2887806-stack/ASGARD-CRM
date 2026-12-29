#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-580/Nikita: voice-realtime (пилот на синтетических счетах).

Порядок: гейты → snapshot → upload → sha256 → рестарт CRM (маршрут) → перезапуск
демона на 9093 с обязательными VOICE_REALTIME_PHONE/DIRECTION → health → smoke.

Требует ОТДЕЛЬНОЙ команды пользователя на запуск. Ничего не деплоит само.

ВАЖНО:
- Прод-`src/routes/voice-realtime.js` (502 стр.) СТАРШЕ и содержит реальный
  `/invoices/decide` через `payment-mail.applyDecision`; локальная версия (313)
  закрывает его до 403 и добавляет JOURNAL_ROLES. Заливка снижает риск, но
  удаляет applyDecision-логику — при необходимости её портировать отдельно.
- Демон на 9093 при старте без `VOICE_REALTIME_PHONE=+79160614809` закроет
  звонок гейтом `pilot_local_gate`: переменные задаются в рестарт-скрипте.
- `apply_silent_revert` не нужен: новые файлы voice-realtime на проде отсутствуют
  или обновляются этим скриптом целиком.

Запуск: python tools/deploy_d580_nikita_20_28_1139.py --i-acknowledge-write
"""
from __future__ import annotations

import hashlib
import io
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
VER = "20.28.1156"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# Файлы движка Никиты (каталог целиком: новые файлы + обновлённые).
ENGINE_FILES = [
    "tools/voice-realtime/index.js",
    "tools/voice-realtime/state.js",
    "tools/voice-realtime/invoice-pilot.js",
    "tools/voice-realtime/dialog-recovery.js",
    "tools/voice-realtime/voice-language.js",
    "tools/voice-realtime/turn-detector.js",
    "tools/voice-realtime/retention.js",
    "tools/voice-realtime/live-cases.js",
    "tools/voice-realtime/live-emulate.js",
    "tools/voice-realtime/realtime-client.js",
    "tools/voice-realtime/report.js",
    "tools/voice-realtime/store.js",
    "tools/voice-realtime/campaign-runner.js",
    "tools/voice-realtime/money-words.js",
    "tools/voice-realtime/framer.js",
    "tools/voice-realtime/scenarios/ov-invoices.js",
    "tools/voice-realtime/scenarios/others.js",
    "tools/voice-realtime/scenarios/friend-call.js",
    "tools/voice-realtime/mimir-bridge.js",
    "tools/voice-realtime/emulator-bus.js",
    "tools/voice-realtime/two-nikitas.js",
    "tools/voice-realtime/audio/playback.js",
    "tools/voice-realtime/audio/barge.js",
    "tools/voice-realtime/audio/echo.js",
    "tools/voice-realtime/audio/resampler.js",
    "tools/voice-realtime/audio/gen-fallbacks.js",
    "tools/voice-realtime/audio/fallbacks/manifest.json",
    "tools/voice-realtime/audio/fallbacks/silence-check.slin",
    "tools/voice-realtime/audio/fallbacks/no-connection.slin",
    "tools/voice-realtime/audio/fallbacks/goodbye.slin",
    "tools/voice-realtime/audio/fallbacks/voicemail.slin",
    "src/routes/voice-realtime.js",
    # voice-queue.js отсутствует на проде, но требуется маршрутом и campaign-runner.
    "src/services/voice-queue.js",
    # Потоковый TTS (streamSlin) и нормализация речи; без них новый state.js не озвучит проверенные реплики.
    "tools/olesya-lib.js",
    "tools/olesya-speech-text.js",
    "public/assets/js/ai-calls.js",
    "public/assets/css/ai-calls.css",
    "public/assets/js/app.js",
    "public/index.html",
    "public/sw.js",
    # Скрипт 10 пилотных звонков (запускается на сервере после выкатки).
    "tools/pilot-calls-nikita.js",
]

# Прегены устаревшего формата не едут: goodbye-evening.slin удалён намеренно.
DELETE_REMOTE = [
    "tools/voice-realtime/audio/fallbacks/goodbye-evening.slin",
]

MARKERS = [
    ("tools/voice-realtime/index.js", "pilotGateAllowed", "D-580: локальный гейт пилота"),
    ("tools/voice-realtime/index.js", "VOICE_REALTIME_PHONE", "D-580: гейт требует PHONE"),
    ("tools/voice-realtime/invoice-pilot.js", "isUnknownSource", "D-580: «не знаю» на контур"),
    ("tools/voice-realtime/state.js", "peakRms", "D-580: отсев фантомов по пику"),
    ("tools/voice-realtime/state.js", "invoice_response_cancel", "D-580: отмена автоответа пилота"),
    ("src/routes/voice-realtime.js", "JOURNAL_ROLES", "D-580: роли журнала"),
    ("public/assets/js/app.js", "AI_CALLS_ROLES", "D-580: роли меню Звонки ИИ"),
    ("public/assets/js/ai-calls.js", "renderActions", "D-580: таблица действий"),
    ("tools/pilot-calls-nikita.js", "i-acknowledge-calls", "D-580: гейт запуска пилотных звонков"),
    ("src/services/voice-queue.js", "pg_advisory_xact_lock", "D-580: очередь/DNC/перезвоны"),
    ("tools/olesya-lib.js", "streamSlin", "D-580: потоковый TTS"),
    ("tools/voice-realtime/state.js", "synthesizeVerifiedStream", "D-580: потоковая озвучка"),
    ("tools/voice-realtime/scenarios/friend-call.js", "ask_mimir", "D-580: свободный разговор (звонок другу)"),
    ("tools/voice-realtime/mimir-bridge.js", "runVoiceTurn", "D-580: мост к Мимиру"),
]

RESTART_SCRIPT = r"""#!/usr/bin/env bash
# Перезапуск демона Никиты (пилот, порт 9093). Секреты — из .env.
set -euo pipefail
ROOT=/var/www/asgard-crm
cd "$ROOT"
if [ ! -f "$ROOT/.env" ]; then echo "ERROR: нет $ROOT/.env"; exit 1; fi
set -a
. "$ROOT/.env"
set +a
for v in DB_PASSWORD OLESYA_YANDEX_TTS_KEY OLESYA_YANDEX_TTS_FOLDER VOICE_REALTIME_TOKEN; do
  if [ -z "${!v:-}" ]; then echo "ERROR: не задана обязательная переменная $v в .env"; exit 1; fi
done
export ASGARD_ROOT="$ROOT"
export VOICE_REALTIME_PORT="${VOICE_REALTIME_PORT:-9093}"
export VOICE_REALTIME_SCENARIO='friend-call'
export VOICE_REALTIME_DRY_RUN="${VOICE_REALTIME_DRY_RUN:-1}"
export VOICE_REALTIME_HYBRID='0'
export VOICE_REALTIME_PICKUP_WAIT_MS="${VOICE_REALTIME_PICKUP_WAIT_MS:-1500}"
# ЖЁСТКО обязательные значения пилота (нельзя переопределить .env):
export VOICE_REALTIME_PHONE='+79160614809'
export VOICE_REALTIME_DIRECTION='outbound'
export VOICE_REALTIME_API_URL="${VOICE_REALTIME_API_URL:-http://127.0.0.1:3000}"
export VOICE_REALTIME_LOG_FILE="${VOICE_REALTIME_LOG_FILE:-$ROOT/tmp/olesya-calls-rt.jsonl}"
export VOICE_REALTIME_RECORD_AUDIO="${VOICE_REALTIME_RECORD_AUDIO:-1}"
export OLESYA_CACHE_DIR="$ROOT/tmp/olesya-cache"
mkdir -p "$ROOT/tmp/olesya-cache/tts" "$ROOT/tmp/calls-rt" "$ROOT/uploads/private/voice-realtime"

pkill -f 'node /var/www/asgard-crm/tools/voice-realtime/index.js --port' 2>/dev/null || true
sleep 1
for i in 1 2 3 4 5; do
  if ! pgrep -f 'node /var/www/asgard-crm/tools/voice-realtime/index.js --port' >/dev/null 2>&1; then break; fi
  pkill -9 -f 'node /var/www/asgard-crm/tools/voice-realtime/index.js --port' 2>/dev/null || true
  sleep 1
done
for i in 1 2 3 4 5; do
  if ! ss -lntp 2>/dev/null | grep -q ":${VOICE_REALTIME_PORT} "; then break; fi
  sleep 1
done

LOCK="$ROOT/tmp/voice-realtime.lock"
# Дождаться освобождения lock-файла: старый демон был под flock, и если
# блокировка ещё держится, новый `flock -n` молча завершится без запуска.
for i in 1 2 3 4 5 6 7 8 9 10; do
  if flock -n "$LOCK" true 2>/dev/null; then break; fi
  sleep 1
done
setsid nohup flock -n "$LOCK" node "$ROOT/tools/voice-realtime/index.js" --port "$VOICE_REALTIME_PORT" \
  >> "$ROOT/tmp/voice-realtime.log" 2>&1 < /dev/null &
sleep 2
COUNT=$(pgrep -f '^node /var/www/asgard-crm/tools/voice-realtime/index.js --port' | wc -l)
ss -lntp | grep ":${VOICE_REALTIME_PORT} " || (echo "NOT LISTENING on ${VOICE_REALTIME_PORT}"; tail -40 "$ROOT/tmp/voice-realtime.log"; exit 1)
echo "instances=$COUNT port=${VOICE_REALTIME_PORT}"
if [ "$COUNT" -ne 1 ]; then echo "WARNING: expected 1 daemon, got $COUNT"; pgrep -af 'voice-realtime/index.js'; fi
tail -3 "$ROOT/tmp/voice-realtime.log" 2>/dev/null || true
"""


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("no key")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def run(ssh, cmd: str, timeout: int = 180):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    return (
        o.channel.recv_exit_status(),
        o.read().decode("utf-8", "replace"),
        e.read().decode("utf-8", "replace"),
    )


def main() -> int:
    if "--i-acknowledge-write" not in sys.argv:
        raise SystemExit("Отказ: нужен флаг --i-acknowledge-write (деплой только по команде пользователя)")

    # ── 0. Все файлы на месте и не пусты ──────────────────────────────────
    blobs = {}
    for rel in ENGINE_FILES:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        blob = p.read_bytes()
        if not blob:
            raise SystemExit(f"пустой файл: {rel}")
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        text = blobs[rel].decode("utf-8", "replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    # ── 1. Гейты ──────────────────────────────────────────────────────────
    subprocess.check_call(["node", "tests/voice-realtime/run.js"], cwd=str(ROOT))
    print("  PASS voice-realtime tests")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)
    print(f"  PASS shell_guard {VER} deploy_gate")
    subprocess.check_call(["node", "tools/verify_index_tags.js"], cwd=str(ROOT))
    print("  PASS verify_index_tags")

    # ── 2. SSH + проверка cache-busting + snapshot ─────────────────────────
    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        # 0b. Cache-busting: фронт-файлы изменились → SHELL_VERSION (VER) обязан
        # отличаться от прод-версии. Если версия на проде уже равна VER, а файлы
        # отличаются — клиенты возьмут старые JS из кэша; останавливаемся.
        _, prod_ver_out, _ = run(ssh, f"grep -m1 -oE \"SHELL_VERSION = '[0-9.]+'\" {REMOTE}/public/sw.js | grep -oE '[0-9.]+' || true", timeout=30)
        prod_ver = prod_ver_out.strip()
        if prod_ver == VER:
            changed = []
            for rel in ("public/assets/js/app.js", "public/assets/js/ai-calls.js", "public/assets/css/ai-calls.css"):
                local_md5 = md5(blobs[rel]) if rel in blobs else md5((ROOT / rel).read_bytes())
                _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} 2>/dev/null | cut -d' ' -f1 || true", timeout=30)
                if out.strip() and out.strip() != local_md5:
                    changed.append(rel)
            if changed:
                raise SystemExit(
                    "СТОП: изменены фронт-файлы " + ", ".join(changed) +
                    ", а SHELL_VERSION на проде уже равен " + VER +
                    " — клиенты получат старые JS из кэша.\n"
                    "Запустите: node tools/bump_shell_version.js <новая_версия>, обновите VER в этом скрипте и повторите."
                )
        print(f"  OK cache-busting: прод={prod_ver or '?'} → деплой={VER}")

        # 0c. Незавершённые чужие фичи в общем app.js: локальный app.js содержит
        # маршрут /print (AsgardPrintPage), но print.js на проде отсутствует и в
        # состав деплоя не входит — после выкатки у клиентов был бы мёртвый пункт.
        local_app = blobs["public/assets/js/app.js"].decode("utf-8", "replace")
        if "AsgardPrintPage" in local_app:
            _, out_print, _ = run(ssh, f"test -f {REMOTE}/public/assets/js/print.js && echo PRESENT || echo MISSING", timeout=30)
            if "PRESENT" not in out_print:
                raise SystemExit(
                    "СТОП: локальный app.js содержит /print (AsgardPrintPage), а на проде нет "
                    "public/assets/js/print.js — после выкатки пункт «Печать» упадёт.\n"
                    "Либо выкатить print целиком отдельной задачей (print.js + тег в index.html), "
                    "либо не везти /print в этом деплое."
                )
            print("  OK print: print.js на проде есть")
        else:
            print("  OK print: локальный app.js без /print")

        snap = f"/root/snapshots/asgard-crm-pre-nikita-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in ENGINE_FILES)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && cp -a --parents {remotes} {snap}/ 2>/dev/null; "
            f"cp -a /etc/asterisk/extensions_asgard_test.conf {snap}/ 2>/dev/null || true; du -sh {snap}",
            timeout=180,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        # ── 3. tar и загрузка ────────────────────────────────────────────
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "nikita.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in ENGINE_FILES:
                    blob = blobs[rel]
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
                rs = RESTART_SCRIPT.encode("utf-8")
                info = tarfile.TarInfo("tmp/restart-nikita.sh")
                info.size = len(rs)
                info.mode = 0o755
                tf.addfile(info, io.BytesIO(rs))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-nikita-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'",
            timeout=60,
        )
        print(out.strip() or err.strip()[:300])
        if "md5 tar OK" not in out:
            run(ssh, f"rm -f {remote_tar}", timeout=30)
            raise SystemExit("tar md5 mismatch — распаковка отменена")

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            + " ".join(f"rm -f {REMOTE}/{d};" for d in DELETE_REMOTE) +
            " chown www-data:www-data " + " ".join(f"{REMOTE}/{rel}" for rel in ENGINE_FILES) + " 2>/dev/null || true; "
            "echo '  extracted'",
            timeout=300,
        )
        print(out.strip() or err.strip()[:600])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        bad = []
        for rel in ENGINE_FILES:
            local = md5(blobs[rel])
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(ENGINE_FILES)} files")

        # ── 4. Рестарт CRM (маршрут) + health ────────────────────────────
        run(ssh, "systemctl restart asgard-crm", timeout=120)
        print("  restarted asgard-crm")
        health = ""
        for _ in range(30):
            time.sleep(2)
            _, health, _ = run(ssh, "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true", timeout=30)
            if health.strip() in ("200", "204"):
                break
        print(f"  health={health.strip()}")
        if health.strip() not in ("200", "204"):
            raise SystemExit("health failed")

        # ── 5. Демон Никиты на 9093 ──────────────────────────────────────
        code, out, err = run(ssh, "bash /var/www/asgard-crm/tmp/restart-nikita.sh", timeout=120)
        print(out.strip() or err.strip()[:800])
        if code != 0:
            raise SystemExit("daemon restart failed")

        # ── 6. Проверки после ────────────────────────────────────────────
        checks = [
            "cd /var/www/asgard-crm && pgrep -af 'tools/voice-realtime/index.js'",
            "cd /var/www/asgard-crm && grep -c JOURNAL_ROLES src/routes/voice-realtime.js",
            "cd /var/www/asgard-crm && grep -c pilotGateAllowed tools/voice-realtime/index.js",
            "cd /var/www/asgard-crm && grep -E '^VOICE_REALTIME_(PHONE|DIRECTION)=' <(tr '\\0' '\\n' < /proc/$(pgrep -f 'tools/voice-realtime/index.js' | head -1)/environ) || true",
            "curl -sS -o /dev/null -w 'journal=%{http_code}\\n' -H 'X-Voice-Token: ' http://127.0.0.1:3000/api/voice-realtime/journal || true",
            "curl -sS -o /dev/null -w 'queue=%{http_code}\\n' -H \"X-Voice-Token: $(grep -m1 '^VOICE_REALTIME_TOKEN=' /var/www/asgard-crm/.env | cut -d= -f2-)\" http://127.0.0.1:3000/api/voice-realtime/invoices/queue || true",
            "journalctl -u asgard-crm -n 80 --no-pager | grep -cE 'DatabaseError|UnhandledRejection|uncaught' || true",
        ]
        for c in checks:
            _, o, e = run(ssh, c, timeout=60)
            print("  >", (o.strip() or e.strip())[:300])

        print("=== DEPLOY OK ===")
        print(f"snapshot: {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
