-- Stabyl console store: one table per collection, one row per record.
-- Run once in the new project's SQL editor (or `supabase db push` with this as a migration).
-- Every table is keyed by (state_id, id): state_id keeps separate consoles apart in one project
-- ("default" is the deployment, "local" the dev server).
-- Row-level security is on with no policies: only the service role key reads or writes.

-- Everything that isn't a collection: sequences, settings, rates and their history, openings,
-- sign-in secret, tax defaults. rev changes on every write; a server instance that holds an
-- older rev reloads.
create table if not exists public.stabyl_meta (
  state_id text primary key,
  data jsonb not null,
  rev text not null,
  updated_at timestamptz not null default now()
);

do $$
declare
  t text;
begin
  foreach t in array array['journals', 'bc_log', 'bc_details', 'clients', 'agents', 'users', 'statements', 'control_runs', 'recon_items', 'statement_imports', 'statement_lines', 'matches', 'bridge_activity', 'bridge_invoices', 'rate_history', 'rate_history_meta'] loop
    execute format(
      'create table if not exists public.%I (
         state_id text not null,
         id text not null,
         pos bigint not null default 0,
         data jsonb not null,
         updated_at timestamptz not null default now(),
         primary key (state_id, id)
       )', 'stabyl_' || t);
    execute format('alter table public.%I enable row level security', 'stabyl_' || t);
    execute format('revoke all on public.%I from anon, authenticated', 'stabyl_' || t);
  end loop;
end $$;
alter table public.stabyl_meta enable row level security;
revoke all on public.stabyl_meta from anon, authenticated;

-- Journals: the columns reports and SQL look-ups filter on, kept in step with data
alter table public.stabyl_journals add column if not exists status text generated always as (data ->> 'status') stored;
alter table public.stabyl_journals add column if not exists value_date text generated always as (data ->> 'value_date') stored;
alter table public.stabyl_journals add column if not exists event_type text generated always as (data ->> 'event_type') stored;
create index if not exists stabyl_journals_status on public.stabyl_journals (state_id, status);
create index if not exists stabyl_journals_value_date on public.stabyl_journals (state_id, value_date);

-- The collections stabyl_load returns (bc_details is read one row at a time)
create or replace function public.stabyl_collections() returns text[] language sql immutable as $$
  select array['journals', 'bc_log', 'clients', 'agents', 'users', 'statements', 'control_runs', 'recon_items', 'statement_imports', 'statement_lines', 'matches', 'bridge_activity', 'bridge_invoices', 'rate_history', 'rate_history_meta']
$$;

-- The whole state of one console: { rev, meta, tables: { journals: [{ id, pos, data }], ... } },
-- or null when there is none
create or replace function public.stabyl_load(p_state text) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  m record;
  t text;
  recs jsonb;
  out jsonb := '{}'::jsonb;
begin
  select data, rev into m from stabyl_meta where state_id = p_state;
  if not found then return null; end if;
  foreach t in array stabyl_collections() loop
    execute format('select coalesce(jsonb_agg(jsonb_build_object(''id'', id, ''pos'', pos, ''data'', data) order by pos), ''[]''::jsonb) from %I where state_id = $1', 'stabyl_' || t)
      into recs using p_state;
    out := out || jsonb_build_object(t, recs);
  end loop;
  return jsonb_build_object('rev', m.rev, 'meta', m.data, 'tables', out);
end $$;

-- One write, in one transaction: { rev, meta?, tables: { journals: { clear?, upsert: [{ id, pos, data }], delete: [id] } } }.
-- clear empties the collection first (a full write). meta left out keeps the stored one.
create or replace function public.stabyl_apply(p_state text, p_changes jsonb) returns text
language plpgsql set search_path = public as $$
declare
  t text;
  c jsonb;
begin
  if p_changes ? 'meta' then
    insert into stabyl_meta (state_id, data, rev, updated_at) values (p_state, p_changes -> 'meta', p_changes ->> 'rev', now())
    on conflict (state_id) do update set data = excluded.data, rev = excluded.rev, updated_at = now();
  else
    update stabyl_meta set rev = p_changes ->> 'rev', updated_at = now() where state_id = p_state;
    if not found then raise exception 'stabyl_apply: no state %: the first write must carry meta', p_state; end if;
  end if;
  for t, c in select key, value from jsonb_each(coalesce(p_changes -> 'tables', '{}'::jsonb)) loop
    if not (t = any (stabyl_collections() || array['bc_details'])) then raise exception 'stabyl_apply: unknown collection %', t; end if;
    if coalesce((c ->> 'clear')::boolean, false) then
      execute format('delete from %I where state_id = $1', 'stabyl_' || t) using p_state;
    end if;
    if jsonb_array_length(coalesce(c -> 'delete', '[]'::jsonb)) > 0 then
      execute format('delete from %I where state_id = $1 and id in (select jsonb_array_elements_text($2))', 'stabyl_' || t) using p_state, c -> 'delete';
    end if;
    if jsonb_array_length(coalesce(c -> 'upsert', '[]'::jsonb)) > 0 then
      execute format(
        'insert into %I (state_id, id, pos, data, updated_at)
         select $1, r ->> ''id'', coalesce((r ->> ''pos'')::bigint, 0), r -> ''data'', now() from jsonb_array_elements($2) r
         on conflict (state_id, id) do update set pos = excluded.pos, data = excluded.data, updated_at = now()', 'stabyl_' || t)
        using p_state, c -> 'upsert';
    end if;
  end loop;
  return p_changes ->> 'rev';
end $$;

-- Newer projects don't grant tables in public to service_role by default: grant them here
grant usage on schema public to service_role;
grant select, insert, update, delete on public.stabyl_meta to service_role;
do $$
declare
  t text;
begin
  foreach t in array stabyl_collections() || array['bc_details'] loop
    execute format('grant select, insert, update, delete on public.%I to service_role', 'stabyl_' || t);
  end loop;
end $$;

revoke all on function public.stabyl_load(text) from public, anon, authenticated;
revoke all on function public.stabyl_apply(text, jsonb) from public, anon, authenticated;
revoke all on function public.stabyl_collections() from public, anon, authenticated;
grant execute on function public.stabyl_load(text) to service_role;
grant execute on function public.stabyl_apply(text, jsonb) to service_role;
grant execute on function public.stabyl_collections() to service_role;
