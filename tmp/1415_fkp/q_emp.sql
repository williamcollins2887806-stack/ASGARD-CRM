\pset pager off
\pset format unaligned
\pset tuples_only on
select column_name from information_schema.columns where table_name='employees' order by ordinal_position;
