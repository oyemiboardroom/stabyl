# Supabase state store

The API server keeps the whole console state as one JSON document. When `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` are set, it stores it in one row of a Supabase table, so data
survives restarts and Vercel cold starts. Without them it uses `server/data/db.json`.

Table (already created in the Loyacc Staging project):

```sql
create table public.stabyl_state (
  id text primary key,
  data jsonb not null,
  rev text not null,
  updated_at timestamptz not null default now()
);
alter table public.stabyl_state enable row level security;
revoke all on public.stabyl_state from anon, authenticated;
```

Row-level security with no policies means only the service role key can read or write it.

How it works: each API request checks the row's `rev` and reloads the document if another
server instance wrote since; a request that changes data writes the document back before it
answers. Writes are last-write-wins, so two people changing data at the same moment can
overwrite each other. Fine for a demo; a production ledger needs real tables.

`STABYL_STATE_ID` (default `default`) picks the row, so local dev and the deployed app can keep
separate data by using different ids. An empty row is seeded with the demo data on first use.
