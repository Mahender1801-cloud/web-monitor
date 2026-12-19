-- Second reclaim pass after the tighter retention windows (CLUSTER rewrites the tables compactly).
-- in a migration; CLUSTER can, and it rewrites the table + indexes compactly). Brief lock only.
set local statement_timeout = 0;
do $$
declare r record; ix text;
begin
  for r in select c.oid, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r'
             and pg_total_relation_size(c.oid) > 20*1024*1024 loop
    select i.indexrelid::regclass::text into ix from pg_index i
      where i.indrelid = r.oid and i.indisvalid and i.indpred is null and i.indexprs is null
      order by i.indisprimary desc, i.indisunique desc limit 1;
    if ix is not null then
      raise notice 'cluster % using %', r.relname, ix;
      execute format('cluster public.%I using %s', r.relname, ix);
    end if;
  end loop;
end $$;
