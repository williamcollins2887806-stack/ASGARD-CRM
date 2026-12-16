#!/bin/bash
# Уникальные диагностические строки ТВ-клиента за последние минуты
LOG=$(journalctl -u asgard-crm --since "20 min ago" --no-pager 2>/dev/null)

echo "=== toggleCam и камера ==="
echo "$LOG" | grep -E "toggleCam|camera attempt|camera settings|камер найдено|все попытки" \
  | sed -E 's/^.*"line":"//; s/\\"/"/g' | sort | uniq -c | sort -rn | head -15

echo
echo "=== микрофон ==="
echo "$LOG" | grep -E "mic|микрофон|Микрофон|audio|аудио" \
  | sed -E 's/^.*"line":"//; s/\\"/"/g' | sort | uniq -c | sort -rn | head -15

echo
echo "=== публикация треков ==="
echo "$LOG" | grep -E "publishing track|unpublishing track" \
  | sed -E 's/^.*"line":"//' | sed -E 's/,\\"trackInfo.*//' | sort | uniq -c | head -12

echo
echo "=== финальная статистика ==="
echo "$LOG" | grep "final track stats" \
  | sed -E 's/^.*"line":"//' | sed -E 's/\\"/"/g' | head -4

echo
echo "=== предупреждения ==="
echo "$LOG" | grep -E '"line":"\[(warn|error|fatal)\]' \
  | sed -E 's/^.*"line":"//; s/\\"/"/g' | sort -u | head -12
