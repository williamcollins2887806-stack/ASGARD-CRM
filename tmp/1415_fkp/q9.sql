\pset pager off
select email_id, filename, original_filename, size, file_path from email_attachments where email_id in (5995, 5991, 5897, 5895, 5888, 5868) order by email_id, id;
