\pset pager off
select id, direction, from_email, subject, email_date from emails where subject ilike '%1415%' or subject ilike '%Арктич%' or subject ilike '%манифольд%' or body_text ilike '%1415%' order by email_date desc limit 30;
