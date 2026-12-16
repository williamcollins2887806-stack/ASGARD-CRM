#!/bin/bash
export PGPASSWORD=123456789
echo "=== MIGRATIONS V56x ==="
psql -U asgard -d asgard_crm -t -c "SELECT name, executed_at FROM migrations WHERE name LIKE 'V56%' ORDER BY name;"
echo "=== COLUMNS ==="
psql -U asgard -d asgard_crm -t -c "SELECT column_name FROM information_schema.columns WHERE table_name='payment_invoices' AND (column_name LIKE 'prev_%' OR column_name IN ('resubmit_count','last_resubmit_at','last_resubmit_by')) ORDER BY column_name;"
echo "=== INVOICE 542 ==="
psql -U asgard -d asgard_crm -c "SELECT id, supplier_name, amount, status, payment_status, resubmit_count, prev_dir_approved_by, prev_dir_approved_at, prev_return_comment, last_resubmit_at, approval_expires_at FROM payment_invoices WHERE id=542;"
echo "=== QUEUE awaiting_dir count ==="
psql -U asgard -d asgard_crm -t -c "SELECT count(*) FROM payment_invoices WHERE status='awaiting_dir';"
echo "=== 542 in queue? ==="
psql -U asgard -d asgard_crm -t -c "SELECT id, supplier_name, amount, resubmit_count FROM payment_invoices WHERE status='awaiting_dir' AND id=542;"
echo "=== SHELL VERSION PROD ==="
grep -o "SHELL_VERSION *= *'[^']*'" /var/www/asgard-crm/public/sw.js | head -3
grep -o "ASGARD_SHELL_VERSION *= *'[^']*'" /var/www/asgard-crm/public/index.html | head -3
echo "=== PROD bundle strings ==="
grep -l "ПЕРЕДЕЛКА" /var/www/asgard-crm/public/m/assets/*.js 2>/dev/null
echo "=== PROD InvoiceUploadSheet message logic ==="
grep -l "уже отправлен" /var/www/asgard-crm/public/m/assets/*.js 2>/dev/null
echo "=== PROD approval.js has prev fields? ==="
grep -c "prev_dir_approved_at" /var/www/asgard-crm/src/routes/approval.js
grep -c "prev-approval" /var/www/asgard-crm/src/lib/prev-approval.js 2>/dev/null || echo "NO prev-approval.js ON PROD"
echo "=== PROD skipText ==="
grep -c "skipText" /var/www/asgard-crm/src/routes/payment-invoices.js
