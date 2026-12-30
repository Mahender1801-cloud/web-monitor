-- Since the project was recreated (mid-Sep) these tables lost their id / created_at defaults, so every new row
-- was stored with NULL id and NULL date: invisible to the Docker sync (never backed up) and to date filters.
-- Fix: give them defaults again, and number the existing rows (from 100000, above every id the archive holds).
-- created_at of the old rows stays NULL on purpose - the real time is unknown and must not be invented.
do $$
declare t text; seq text;
begin
  foreach t in array array['script_audit','optimize_audit','benchmarks','alerts','task_checks','psi_results','synthetic_runs'] loop
    seq := t || '_fix_id_seq';
    execute format('create sequence if not exists public.%I start 100000', seq);
    execute format('update public.%I set id = nextval(%L) where id is null', t, 'public.' || seq);
    if not exists (select 1 from information_schema.columns where table_schema='public' and table_name=t and column_name='id' and is_identity='YES') then
      execute format('alter table public.%I alter column id set default nextval(%L)', t, 'public.' || seq);
    end if;
    execute format('alter table public.%I alter column created_at set default now()', t);
    execute format('grant usage, select on sequence public.%I to anon, authenticated, service_role', seq);
  end loop;
end $$;
