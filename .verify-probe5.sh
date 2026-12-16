export PGPASSWORD=123456789
echo "=== search prod src+tools for the TTL resubmit comment ==="
grep -rn "новым сроком" /var/www/asgard-crm/src /var/www/asgard-crm/tools 2>/dev/null | head
echo "=== search local-repo tools (uploaded?) ==="
grep -rn "очередь директора" /var/www/asgard-crm/src /var/www/asgard-crm/tools 2>/dev/null | head
echo "=== approval_comments recent for payment_invoices (last 10) ==="
psql -U asgard -d asgard_crm -c "SELECT entity_id, action, left(comment,60) AS c, created_at, created_by FROM approval_comments WHERE entity_type='payment_invoices' AND action='resubmit' ORDER BY created_at DESC LIMIT 10;"
echo "=== 542 all comments with author ==="
psql -U asgard -d asgard_crm -c "SELECT id, action, created_by, left(comment,50) c, created_at FROM approval_comments WHERE entity_type='payment_invoices' AND entity_id=542 ORDER BY created_at;"
echo "=== does prod approvalService resubmit have TTL param? ==="
sed -n '1105,1150p' /var/www/asgard-crm/src/services/approvalService.js
