#!/bin/bash
P=/var/www/asgard-crm
echo "=== director-analytics.js: md5 + line count + mtime ==="
md5sum $P/src/routes/director-analytics.js; wc -l $P/src/routes/director-analytics.js; ls -la $P/src/routes/director-analytics.js
echo "=== строки 560..600 прода ==="
sed -n '560,600p' $P/src/routes/director-analytics.js
echo "=== строки 615..640 прода ==="
sed -n '615,640p' $P/src/routes/director-analytics.js
echo "=== период: periodSql в проде ==="
sed -n '155,190p' $P/src/routes/director-analytics.js
echo "=== все db.query в overview apps, где NOT_JUNK без params ==="
grep -n "NOT_JUNK_TENDER_SQL" $P/src/routes/director-analytics.js
