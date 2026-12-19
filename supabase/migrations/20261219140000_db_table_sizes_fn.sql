create or replace function public.db_table_sizes() returns table(tbl text, total_mb numeric, table_mb numeric, index_mb numeric, est_rows bigint)
language sql stable security definer set search_path = public as
$$ select c.relname::text, round(pg_total_relation_size(c.oid)/1048576.0,1), round(pg_relation_size(c.oid)/1048576.0,1),
          round(pg_indexes_size(c.oid)/1048576.0,1), c.reltuples::bigint
   from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r'
   order by pg_total_relation_size(c.oid) desc limit 15 $$;
revoke all on function public.db_table_sizes() from public, anon, authenticated;
grant execute on function public.db_table_sizes() to service_role;
