-- Daily "what is stopping shoppers" report written by insights/model.py (runs on the Docker archive).
-- Contains only aggregate counts and recommendations - no personal data.
create table if not exists public.insight_reports (
  day date primary key,
  generated_at timestamptz not null default now(),
  report jsonb not null
);
alter table public.insight_reports enable row level security;
drop policy if exists insight_reports_read on public.insight_reports;
create policy insight_reports_read on public.insight_reports for select to anon, authenticated using (true);
grant select on public.insight_reports to anon, authenticated;
grant all on public.insight_reports to service_role;
