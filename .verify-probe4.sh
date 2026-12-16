export PGPASSWORD=123456789
echo "=== prod approvalService resubmit comments ==="
grep -n "возвращён в очередь директора" -r /var/www/asgard-crm/src /var/www/asgard-crm/tools 2>/dev/null
echo "=== prod approvalService line 1150-1160 ==="
grep -n "writeApprovalComment" /var/www/asgard-crm/src/services/approvalService.js | head -20
echo "=== prod: does resubmit still update approval_expires_at? ==="
grep -n "approval_expires_at = CASE WHEN" /var/www/asgard-crm/src/services/approvalService.js
echo "=== prod: prev_* in resubmit UPDATE? ==="
grep -n "prev_dir_approved_by = COALESCE" /var/www/asgard-crm/src/services/approvalService.js
echo "=== prod: resubmit_count increment ==="
grep -n "resubmit_count       = COALESCE" /var/www/asgard-crm/src/services/approvalService.js
echo "=== prod index.html shell tags billing/nd-permits ==="
grep -c "billing" /var/www/asgard-crm/public/index.html
echo "=== local approvalService md5 vs prod ==="
md5sum /var/www/asgard-crm/src/services/approvalService.js
