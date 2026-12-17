-- Delivery log for Shopify webhooks (headers + outcome only; no payload, no personal data).
create table if not exists public.webhook_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  endpoint text, topic text, shop text, outcome text, had_sig boolean, body_len int
);
alter table public.webhook_log enable row level security;
drop policy if exists anon_read_webhook_log on public.webhook_log;
create policy anon_read_webhook_log on public.webhook_log for select to anon using (true);
grant select on public.webhook_log to anon;
grant all on public.webhook_log to service_role;
grant usage, select on all sequences in schema public to service_role;
