#!/bin/bash
# Сырые строки лога: camera settings и разрешения (без обрезки по кавычкам)
LOG=$(journalctl -u asgard-crm --since "3 hours ago" --no-pager 2>/dev/null)

echo "=== camera settings (сырые) ==="
echo "$LOG" | grep "camera settings" | sed -E 's/^.*"line":"//' | sort -u | head -5

echo
echo "=== камер найдено (сырые) ==="
echo "$LOG" | grep "камер найдено" | sed -E 's/^.*"line":"//' | sort -u | head -5

echo
echo "=== разрешения (сырые) ==="
echo "$LOG" | grep "разрешения" | sed -E 's/^.*"line":"//' | sort -u | head -5

echo
echo "=== publishing track (сырые) ==="
echo "$LOG" | grep "publishing track" | sed -E 's/^.*"line":"//' | sort -u | head -6

echo
echo "=== unpublishing track (сырые) ==="
echo "$LOG" | grep "unpublishing track" | sed -E 's/^.*"line":"//' | sort -u | head -6

echo
echo "=== webrtc stats (сырые, последняя) ==="
echo "$LOG" | grep "webrtc stats" | tail -2 | sed -E 's/^.*"line":"//'

echo
echo "=== final track stats ==="
echo "$LOG" | grep "final track stats" | sed -E 's/^.*"line":"//' | head -4
