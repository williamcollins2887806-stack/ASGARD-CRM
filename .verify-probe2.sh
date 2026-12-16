#!/bin/bash
export PGPASSWORD=123456789
echo "=== 542 full prev ==="
psql -U asgard -d asgard_crm -x -c "SELECT id, prev_dir_approved_by, prev_dir_approved_at, prev_dir_comment, prev_return_comment, prev_return_by, prev_return_at, resubmit_count, last_resubmit_by, submitted_at FROM payment_invoices WHERE id=542;"
echo "=== names ==="
psql -U asgard -d asgard_crm -c "SELECT id, name, role FROM users WHERE id IN (3457) OR id IN (SELECT prev_return_by FROM payment_invoices WHERE id=542);"
echo "=== approval_comments 542 ==="
psql -U asgard -d asgard_crm -c "SELECT id, action, comment, created_at FROM approval_comments WHERE entity_type='payment_invoices' AND entity_id=542 ORDER BY created_at;"
echo "=== prod approval.js spread ==="
grep -n "prev-approval" /var/www/asgard-crm/src/routes/approval.js
grep -n "prevApprovalOf" /var/www/asgard-crm/src/routes/approval.js
echo "=== prod desktop asset dirReworkNote ==="
grep -c "dirReworkNote" /var/www/asgard-crm/public/assets/js/approval_payment.js
echo "=== prod mobile Approvals has ПЕРЕДЕЛКА? ==="
grep -c "ПЕРЕДЕЛКА" /var/www/asgard-crm/public/m/assets/Approvals-*.js 2>/dev/null || echo "no"
ls /var/www/asgard-crm/public/m/assets/ | head -20
echo "=== local vs prod approval.js diff summary ==="
diff <(md5sum /var/www/asgard-crm/src/routes/approval.js | cut -d' ' -f1) <(echo x) >/dev/null 2>&1; md5sum /var/www/asgard-crm/src/routes/approval.js
