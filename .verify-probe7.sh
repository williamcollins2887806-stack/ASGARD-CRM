export PGPASSWORD=123456789
echo "=== prod approval_payment.js: rework markers ==="
for p in "ПЕРЕДЕЛКА" "Переделка" "dirReworkNote" "is_resubmit" "prev_return_comment" "data-obs-dl"; do
  printf "%-22s %s\n" "$p" "$(grep -c "$p" /var/www/asgard-crm/public/assets/js/approval_payment.js)"
done
echo "=== prod index.html ref to approval_payment ==="
grep -o "approval_payment.js?v=[0-9.]*" /var/www/asgard-crm/public/index.html
echo "=== prod mobile Approvals chunks ==="
for f in /var/www/asgard-crm/public/m/assets/Approvals-*.js; do
  printf "%s  ПЕРЕДЕЛКА=%s resubmit_count=%s\n" "$(basename $f)" "$(grep -c 'ПЕРЕДЕЛКА' $f)" "$(grep -c 'resubmit_count' $f)"
done
echo "=== prod mobile index references which Approvals ==="
grep -o "Approvals-[A-Za-z0-9_-]*\.js" /var/www/asgard-crm/public/m/assets/index-*.js | sort -u
echo "=== prod InvoiceUploadSheet reason logic (message from server) ==="
grep -o "проверьте поля" /var/www/asgard-crm/public/m/assets/MyRequests-*.js | head -3
echo "=== prod payment-invoices.js skipText ==="
grep -c "skipText" /var/www/asgard-crm/src/routes/payment-invoices.js
grep -c "уже отправлен" /var/www/asgard-crm/src/routes/payment-invoices.js
echo "=== prod prev-approval.js exists ==="
ls -la /var/www/asgard-crm/src/lib/prev-approval.js 2>/dev/null || echo "ABSENT"
