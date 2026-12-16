#!/bin/bash
P=/var/www/asgard-crm
L=/tmp/asgard_24h.log
echo "=== 1. Когда на проде появились мои правки? ==="
ls -la --time-style=+%F_%T "$P/src/routes/client-errors.js" "$P/public/assets/js/client-error-log.js"
echo
echo "=== 2. Это МОЙ код или чужой похожий? ==="
echo "  --- client-errors.js: ключевые маркеры ---"
grep -n "bucketingIdentity\|max: 120\|MAX_COUNT\|group_key" "$P/src/routes/client-errors.js"
echo
echo "  --- client-error-log.js: группировка ---"
grep -c "GROUP_WINDOW_MS" "$P/public/assets/js/client-error-log.js" || echo "0 — значит старая версия"
echo
echo "=== 3. md5 против локального ==="
echo -n "  прод   client-errors.js: "; md5sum "$P/src/routes/client-errors.js" | cut -d' ' -f1
echo -n "  прод   client-error-log.js: "; md5sum "$P/public/assets/js/client-error-log.js" | cut -d' ' -f1
echo
echo "=== 4. 590 в git проде? ==="
cd "$P" && git log --oneline -1 2>/dev/null
git log --oneline -S "20.28.590" -- public/sw.js 2>/dev/null | head -3
echo
echo "=== 5. Кто и когда писал в прод (последние события деплоя) ==="
journalctl -u asgard-crm --since "3 hours ago" --no-pager 2>/dev/null | grep -E "index.html reloaded|buildIndexVersions" | tail -5
echo
echo "=== 6. рестарты за 3 часа ==="
journalctl -u asgard-crm --since "3 hours ago" --no-pager 2>/dev/null | grep -E "Stopping asgard|Started asgard" | tail -6
