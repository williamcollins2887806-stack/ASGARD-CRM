export PGPASSWORD=123456789
echo "=== OBS letter doc 2416 ==="
psql -U asgard -d asgard_crm -c "SELECT id, package_type, invoice_number, deleted_at, obs_letter_status FROM doc_registry WHERE id=2416;"
echo "=== attachments present? ==="
psql -U asgard -d asgard_crm -t -c "SELECT left(attachments::text, 200) FROM doc_registry WHERE id=2416;"
echo "=== awaiting_dir queue rows with resubmit/obs (what director will see) ==="
psql -U asgard -d asgard_crm -c "SELECT id, supplier_name, amount, resubmit_count, prev_dir_approved_by, prev_return_comment IS NOT NULL AS has_reason, payment_source, dir_payment_source FROM payment_invoices WHERE status='awaiting_dir' ORDER BY id DESC;"
echo "=== OBS letter status dist ==="
psql -U asgard -d asgard_crm -c "SELECT obs_letter_status, count(*) FROM doc_registry WHERE obs_letter_doc_id IS NOT NULL GROUP BY 1;"
