\pset pager off
\pset format unaligned
\pset tuples_only on
select 'tender_price='||coalesce(tender_price::text,''), 'tender_price_with_vat='||coalesce(tender_price_with_vat::text,''), 'estimate_value='||coalesce(estimate_value::text,''), 'nmck_snapshot='||coalesce(nmck_snapshot::text,''), 'submission_price='||coalesce(submission_price::text,''), 'our_price_no_vat='||coalesce(our_price_no_vat::text,''), 'our_price_with_vat='||coalesce(our_price_with_vat::text,''), 'kp_price_without_vat='||coalesce(kp_price_without_vat::text,''), 'vat_pct='||coalesce(vat_pct::text,'') from tenders where id=2192;
