# Supabase state store

The API server keeps the console state in memory as one JSON object. When `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` are set it is stored in Supabase, so data survives restarts and
Vercel cold starts. Without them it uses `server/data/db.json`.

There are two layouts. `STABYL_STORE` picks one.

## Tables (`STABYL_STORE=tables`)

There is one table per collection and one row per record. The SQL is in
[`supabase/stabyl-tables.sql`](../supabase/stabyl-tables.sql).

| Table | Holds |
| --- | --- |
| `stabyl_meta` | One row per console: sequences, settings, rates, openings, the sign-in secret and tax defaults, with `rev` |
| `stabyl_journals` | Journals, with generated `status`, `value_date` and `event_type` columns for SQL look-ups |
| `stabyl_bc_log`, `stabyl_bc_details` | The BC call log, and each call's request and response (read only when a call is opened) |
| `stabyl_clients`, `stabyl_agents`, `stabyl_users` | Master data and sign-in accounts |
| `stabyl_statements`, `stabyl_statement_imports`, `stabyl_statement_lines`, `stabyl_matches`, `stabyl_recon_items`, `stabyl_control_runs` | Controls and matching |
| `stabyl_bridge_activity`, `stabyl_bridge_invoices` | The Bridge invoice reconciliation |
| `stabyl_rate_history`, `stabyl_rate_history_meta` | One row per day |

Every table is keyed by `(state_id, id)`. `STABYL_STATE_ID` (default `default`) keeps consoles
apart: the deployment uses `default` and the local dev server uses `local`.

- **Writes.** Each write sends only the records that changed since the last load or write,
  through `stabyl_apply` in one transaction. Approving a journal sends about 3 KB. The old
  layout sent the whole state, about 1.8 MB.
- **Loads.** A cold start reads every table in parallel with plain selects.
- **Reloads.** When another instance has written, a reload fetches only the rows changed since the
  last load, less a one-minute margin, plus each table's row count to catch deletions. An
  earlier version read everything through `stabyl_load`, which built one 4 MB value in the
  database and ran into Supabase's 8-second statement timeout when several instances loaded at
  once. It's still there for SQL use; the server no longer calls it.
- **Positions.** A record keeps its stored position while the order allows, so adding a BC log
  entry and trimming the oldest rewrites no other row.
- **Freshness.** Each request compares `stabyl_meta.rev` and reloads only if another instance
  has written since.
- **Concurrency.** Two instances changing different records no longer overwrite each other. The
  same record is still last-write-wins.
- **Security.** Row-level security is on with no policies. The functions can be run only by
  `service_role`, so only the service role key can read or write.

## Single row (the old layout, the default until switched)

The whole state is one row of `SUPABASE_STATE_TABLE` (default `stabyl_state`). BC details are in
rows `<state id>:bc:<log id>`.

## Moving to a new project

1. **Create the project.** Pick the Frankfurt region (eu-central-1): the Vercel functions run in
   fra1.
2. **Create the tables.** Run `supabase/stabyl-tables.sql` in the new project's SQL editor.
3. **Copy the data.** Pause changes in the console first. Then run this on your machine, with the
   keys in the shell (not in a file you commit):

   ```sh
   SOURCE_SUPABASE_URL=https://<old>.supabase.co SOURCE_SUPABASE_SERVICE_ROLE_KEY=<old key> \
   SUPABASE_URL=https://<new>.supabase.co SUPABASE_SERVICE_ROLE_KEY=<new key> \
   npm run store:migrate -- --dry-run default local
   ```

   - The dry run prints what it would copy and writes nothing.
   - To copy, run it again without `--dry-run`. It reads the old project only.
   - After writing each console, it reads the new tables back and checks that they hold the same
     state, record for record.
   - A console already in the new project is skipped. Pass `--force` to copy it again.
4. **Point the deployment at it.** On Vercel (Production), set `SUPABASE_URL` and
   `SUPABASE_SERVICE_ROLE_KEY` to the new project and add `STABYL_STORE=tables`, then redeploy.
   Do the same in your local `.env` (keep `STABYL_STATE_ID=local` there).
5. **Check it.** Sign in and confirm the journals, users and balances are there, then post
   something.
6. **Keep the old project** for a while as a backup. Going back means restoring the old
   variables and redeploying, but anything written in the new project since the move stays
   there.
