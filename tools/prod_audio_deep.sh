#!/bin/bash
# Полная статистика publishing: есть ли реальный исходящий аудиопоток
LOG=$(journalctl -u asgard-crm --since "45 min ago" --no-pager 2>/dev/null)

echo "=== все publishing track (кратко) ==="
echo "$LOG" | grep -oE '"source":"[a-z]+","muted":(true|false),"enabled":(true|false),"kind":"[a-z]+"' | sort | uniq -c

echo
echo "=== сырые publishing microphone ==="
echo "$LOG" | grep "publishing track" | grep -i microphone \
  | sed -E 's/^.*"line":"//' | sed -E 's/","ts.*//' | head -3

echo
echo "=== mediaStreamTrackId микрофона и настройки ==="
echo "$LOG" | grep -iE "getSettings|trackSettings|audio.*settings" \
  | sed -E 's/^.*"line":"//' | head -5

echo
echo "=== старт AudioRecord / audio session ==="
echo "$LOG" | grep -iE "AudioRecord|startAudioSession|аудиосессия" \
  | sed -E 's/^.*"line":"//' | sort -u | head -6
