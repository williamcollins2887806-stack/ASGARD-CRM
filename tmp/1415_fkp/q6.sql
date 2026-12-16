\pset pager off
select id, direction, subject, email_date, left(regexp_replace(body_text, E'[\n\r]+', ' | ', 'g'), 2500) as body from emails where id in (5995,5994,5991,5897,5895,5888,5868) order by id;
