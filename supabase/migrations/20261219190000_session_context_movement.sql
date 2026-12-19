-- Per-session device / network / location context + sampled movement stream.
-- PRIVATE: RLS is on with NO policy, so the public anon key cannot read or write these tables.
-- Only the service_role key (Vercel /api/track, the Docker sync, the prune scripts) touches them.
-- No IP address, no names/emails, no keystrokes or typed values are ever stored.
create table if not exists public.session_context (
  id            bigint generated always as identity primary key,
  session_id    text not null unique,
  created_at    timestamptz not null default now(),
  -- location: from Vercel's edge IP lookup, city level only (coordinates rounded to 0.1 deg ~ 11 km)
  country text, region text, city text, timezone text, lat numeric(5,1), lon numeric(5,1),
  -- network (Network Information API; Safari/iOS does not expose it, so those rows are null)
  net_type text, downlink numeric, rtt int, save_data boolean, conn_type text,
  -- device / browser
  platform text, ua text, browser text, os text, device text,
  screen_w int, screen_h int, viewport_w int, viewport_h int, dpr numeric(4,2),
  touch_points int, orientation text, color_scheme text, reduced_motion boolean,
  device_memory numeric, cpu_cores int, languages text, tz_offset_min int,
  first_path text, referrer text, movement_sampled boolean not null default false
);
create index if not exists session_context_created_idx on public.session_context (created_at);

create table if not exists public.movement_chunks (
  id          bigint generated always as identity primary key,
  session_id  text not null,
  seq         int  not null,
  path        text,
  t0_ms       bigint not null,          -- epoch ms of the chunk's first event
  dur_ms      int,
  n           int,                      -- number of events in `ev`
  ev          text not null,            -- compact JSON array of events, see webvitals.js "MOVEMENT RECORDER"
  created_at  timestamptz not null default now(),
  unique (session_id, seq)
);
create index if not exists movement_chunks_created_idx on public.movement_chunks (created_at);

-- Adaptive sampling knob read by /api/track and written by scripts/archive_and_prune.mjs
-- (rate falls as the free-tier database fills, to 0 near the limit).
create table if not exists public.track_config (key text primary key, value jsonb not null, updated_at timestamptz not null default now());
insert into public.track_config (key, value) values ('movement', '{"rate":0.25}') on conflict (key) do nothing;

alter table public.session_context enable row level security;
alter table public.movement_chunks enable row level security;
alter table public.track_config    enable row level security;
revoke all on public.session_context, public.movement_chunks, public.track_config from anon, authenticated;
grant all on public.session_context, public.movement_chunks, public.track_config to service_role;
