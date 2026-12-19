-- Rewriting ~7.4k order rows (product lines added to raw) left dead tuples: shop_orders grew 20 -> 35 MB.
-- CLUSTER rewrites the table compactly (short lock, table is small).
do $$
declare ix text;
begin
  select i.indexrelid::regclass::text into ix
  from pg_index i where i.indrelid = 'public.shop_orders'::regclass and i.indisunique and i.indpred is null and i.indexprs is null
  order by i.indisprimary desc limit 1;
  if ix is not null then execute format('cluster public.shop_orders using %s', replace(ix, 'public.', '')); end if;
  analyze public.shop_orders;
end $$;
