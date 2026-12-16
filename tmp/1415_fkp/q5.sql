\pset pager off
select id, tender_number, tender_title, customer_name, status, kp_price_without_vat, kp_price_with_vat, our_price_no_vat, submission_price, vat_pct from tenders where id=2192 or tender_number ilike '%1415%' or tender_title ilike '%Арктич%' or tender_title ilike '%манифольд%' order by id;
