-- Daily pruning leaves dead space and bloated indexes (health_events: 47 MB of index for 72k rows).
-- REINDEX rebuilds the indexes compactly; VACUUM cannot run inside a migration. Writes wait a few seconds.
reindex table public.health_events;
reindex table public.rum_events_all;
reindex table public.ga_daily;
reindex table public.session_context;
reindex table public.funnel_events;
