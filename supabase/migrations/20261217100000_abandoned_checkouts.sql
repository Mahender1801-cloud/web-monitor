-- Abandoned / in-progress checkouts (no names, emails, phones or street addresses are stored).
create table if not exists public.abandoned_checkouts (
  id            bigint primary key,            -- Shopify checkout id
  created_at    timestamptz not null default now(),
  updated_at    timestamptz,
  completed_at  timestamptz,                   -- set once the checkout became an order
  total_price   numeric,
  currency      text,
  items         int,
  line_items    jsonb,                         -- [{name, sku, qty, price}]
  discount_code text,
  discount_amount numeric,
  city          text,
  state         text,
  source        text,
  landing_site  text,
  rum_session   text,
  ga_client_id  text,
  raw           jsonb
);
create index if not exists abandoned_checkouts_created_idx on public.abandoned_checkouts (created_at desc);
alter table public.abandoned_checkouts enable row level security;
drop policy if exists anon_read_abandoned on public.abandoned_checkouts;
create policy anon_read_abandoned on public.abandoned_checkouts for select to anon using (true);
grant select on public.abandoned_checkouts to anon;
grant all on public.abandoned_checkouts to service_role;
