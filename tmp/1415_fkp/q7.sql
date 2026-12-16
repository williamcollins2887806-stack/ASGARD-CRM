\pset pager off
select column_name from information_schema.columns where table_name='email_attachments' order by ordinal_position;
select id, email_id, filename, size, storage_path from email_attachments where email_id in (5995,5994,5991,5897,5895,5888,5868) order by email_id, id;
