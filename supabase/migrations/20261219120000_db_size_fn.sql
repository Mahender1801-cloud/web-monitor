-- Lets the local prune job read the real database size (service role only) and tighten itself.
create or replace function public.db_size_mb() returns numeric
language sql stable security definer set search_path = public as
$$ select round(pg_database_size(current_database()) / 1048576.0, 1) $$;
revoke all on function public.db_size_mb() from public, anon, authenticated;
grant execute on function public.db_size_mb() to service_role;
