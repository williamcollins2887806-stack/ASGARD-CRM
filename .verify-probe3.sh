export PGPASSWORD=123456789
echo "=== 542 prev_dir_comment vs prev_return_comment ==="
psql -U asgard -d asgard_crm -x -c "SELECT id, prev_dir_comment, prev_return_comment, (prev_dir_comment IS NOT DISTINCT FROM prev_return_comment) AS same, prev_dir_approved_by, prev_return_by, resubmit_count, last_resubmit_by, approval_expires_at, last_resubmit_at, dir_comment, dir_approved_by FROM payment_invoices WHERE id=542;"
echo "=== user 3457 name ==="
psql -U asgard -d asgard_crm -t -c "SELECT id, name FROM users WHERE id IN (3457,3473);"
echo "=== 542 obs fields ==="
psql -U asgard -d asgard_crm -c "SELECT id, payment_source, dir_payment_source, doc_registry_id, payment_status, requires_payment FROM payment_invoices WHERE id=542;"
echo "=== 542 registry obs ==="
psql -U asgard -d asgard_crm -c "SELECT id, payment_source, initiator_obs_wanted, obs_letter_doc_id, obs_letter_status FROM doc_registry WHERE id = (SELECT doc_registry_id FROM payment_invoices WHERE id=542);"
echo "=== how many awaiting_dir with resubmit_count>0 ==="
psql -U asgard -d asgard_crm -c "SELECT count(*) FROM payment_invoices WHERE status='awaiting_dir' AND resubmit_count>0;"
echo "=== prod desktop asset obs-dl present ==="
grep -c "data-obs-dl" /var/www/asgard-crm/public/assets/js/approval_payment.js
grep -c "ПЕРЕДЕЛКА" /var/www/asgard-crm/public/assets/js/approval_payment.js
grep -c "dirReworkNote" /var/www/asgard-crm/public/assets/js/approval_payment.js
echo "=== prod mobile Approvals file list ==="
grep -c "resubmit_count" /var/www/asgard-crm/public/m/assets/Approvals-Bg-6Dyre.js
echo "=== prod shell index tags ==="
grep -o "SHELL_VERSION = '[^']*'" /var/www/asgard-crm/public/sw.js | head -2
