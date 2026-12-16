\pset pager off
select id, subject, from_addr, to_addr, received_at, sent_at from emails where subject ilike '%1415%' or subject ilike '%Арктич%' or subject ilike '%манифольд%' order by id desc limit 30;
