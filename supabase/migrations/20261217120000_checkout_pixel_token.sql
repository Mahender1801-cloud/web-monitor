alter table public.abandoned_checkouts add column if not exists token text;
create unique index if not exists abandoned_checkouts_token_uidx on public.abandoned_checkouts (token) where token is not null;
