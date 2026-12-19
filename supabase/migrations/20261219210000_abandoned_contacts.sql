-- PRIVATE contact details for abandoned checkouts (only when the shopper typed them in).
-- RLS on with NO policy and no grants to anon/authenticated: the public key can never read this table.
-- Only the service role (Vercel functions) can read/write; the dashboard reaches it through the key-gated /api/replay.
create table if not exists public.abandoned_contacts (
  checkout_id  bigint primary key,
  email        text,
  phone        text,
  updated_at   timestamptz not null default now(),
  contacted_at timestamptz,
  note         text
);
alter table public.abandoned_contacts enable row level security;
revoke all on public.abandoned_contacts from anon, authenticated;
grant all on public.abandoned_contacts to service_role;
create index if not exists abandoned_contacts_updated_idx on public.abandoned_contacts (updated_at);
