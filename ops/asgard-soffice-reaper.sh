#!/bin/bash
# ASGARD CRM — жнец осиротевших процессов LibreOffice.
#
# Зачем. `/usr/bin/soffice` — shell-обёртка: она делает `exec oosplash`,
# а тот форкает `soffice.bin`. Таймер конвертации в приложении убивал только
# прямого потомка, поэтому реальный `soffice.bin` оставался жив с PPID=1.
# За 42 часа на проде (28–29.11.2026) накопилось 195 таких процессов, они
# съели всю память (load average 198, доступно 94 МиБ) — CRM перестала
# отвечать: грузилась только статика.
#
# Этот скрипт — страховка независимо от приложения. Он НЕ трогает node и
# не перезапускает сервис: убивает только зависшие `soffice.bin`.
#
# Что считается зависшим:
#   1) процесс старше MAX_AGE секунд — рабочая конвертация укладывается
#      в секунды; всё, что висит дольше, — утечка;
#   2) ИЛИ осиротевший (PPID=1) и старше MIN_ORPHAN секунд — родитель
#      (oosplash) уже мёртв, значит результат никто не заберёт.
#
# Порог MAX_AGE намеренно выше таймаута конвертации в приложении (90 с),
# чтобы не убить живую работу на пике.

set -u

MAX_AGE="${ASGARD_SOFFICE_MAX_AGE:-180}"      # сек: дольше — утечка
MIN_ORPHAN="${ASGARD_SOFFICE_MIN_ORPHAN:-120}" # сек: осиротел и старше — утечка
LOG="${ASGARD_SOFFICE_REAPER_LOG:-/var/log/asgard-soffice-reaper.log}"

now="$(date +%s)"
killed=0

log_line() {
  echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG" 2>/dev/null || true
}

for pid in $(pgrep -f 'soffice.bin' 2>/dev/null); do
  [ -d "/proc/$pid" ] || continue
  # Возраст процесса в секундах = now - starttime (в тиках).
  [ -r "/proc/$pid/stat" ] || continue
  hz="$(getconf CLK_TCK 2>/dev/null || echo 100)"
  start_ticks="$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null)"
  btime="$(awk '/^btime/{print $2}' /proc/stat 2>/dev/null)"
  [ -n "$start_ticks" ] && [ -n "$btime" ] || continue
  start_s=$(( btime + start_ticks / hz ))
  age=$(( now - start_s ))
  ppid="$(awk '{print $4}' "/proc/$pid/stat" 2>/dev/null)"

  reason=""
  if [ "$age" -gt "$MAX_AGE" ]; then
    reason="age=${age}s>${MAX_AGE}s"
  elif [ "$ppid" = "1" ] && [ "$age" -gt "$MIN_ORPHAN" ]; then
    reason="orphan ppid=1 age=${age}s>${MIN_ORPHAN}s"
  fi

  if [ -n "$reason" ]; then
    if kill -9 "$pid" 2>/dev/null; then
      killed=$(( killed + 1 ))
      log_line "killed pid=$pid ($reason)"
    fi
  fi
done

if [ "$killed" -gt 0 ]; then
  log_line "total killed=$killed"
fi

# Всегда 0: таймер не должен ругаться, отсутствие утечек — норма.
exit 0
