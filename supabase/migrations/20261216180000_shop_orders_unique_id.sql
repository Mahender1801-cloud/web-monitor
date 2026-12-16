-- The restore dropped constraints, so upserts (ON CONFLICT (id)) from the order webhook and
-- backfills fail with 42P10. Ids verified unique (38,654 rows, 0 duplicates). Idempotent.
create unique index if not exists shop_orders_id_uidx on public.shop_orders (id);
