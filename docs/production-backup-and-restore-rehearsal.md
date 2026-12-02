# Production backup and restore rehearsal

Written 2026-11-28. **Neither procedure has been run.** No backup has been created or read. Part of
`production-deployment-runbook.md`, step 5. Each part needs the owner's approval at the time.

## Where things stand

- On 2026-11-27 the Management API listed **no backup** and point-in-time recovery **off**. Session
  notes say the project is on the Free plan (not checked since).
- Supabase's documentation (read 2026-11-28) offers daily backups on Pro and higher plans, and
  recommends that Free projects export with `supabase db dump`.
- Options: (a) change plan, wait for a backup to be listed **and** still do part A before the
  migrations; or (b) part A alone. A backup that was never restored does not count: do part B either
  way.

```powershell
npx -y supabase@2.120.0 backups list --project-ref eorazvlmqwunmhwviocn
```

## What a database dump does not contain

| Not in the dump                                                             | Keep it by                                                         |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Worker secrets and variables                                                | the owner's password manager; never next to the dump               |
| `GOOGLE_CALENDAR_`, `INSTAGRAM_` and `RAZORPAY_CREDENTIAL_ENCRYPTION_KEY`   | same: without them the encrypted columns of a restore are unusable |
| Auth settings, API keys, Realtime and project settings, database extensions | note them from the dashboard                                       |
| Storage objects (the application code uses no storage bucket)               | download separately if the dashboard shows any                     |
| Custom role passwords                                                       | reset after a restore                                              |
| Sarvam agents and deployments, Vobiz and Cloudflare configuration           | their consoles; a database restore does not rewind them            |

## Rules for the files

- They hold customer data and credentials in encrypted and plain columns. Store them **outside the
  repository and outside any synced folder** (OneDrive, Dropbox), on an encrypted disk.
- Never commit, attach, upload or paste them. Never put the connection string or database password in
  a file or a chat.
- Decide how long to keep them and delete them then.

## Part A: take the backup

Needs: Docker Desktop running; the **direct** connection string, or the session pooler string if your
network has no IPv6 (dashboard → Connect), with the database password percent-encoded. Use
`--db-url` as below, **not** `--linked` (which creates a temporary login role). Quiet period: the
files are separate dumps, so writes between them can differ.

1. In the dashboard SQL editor run `docs/backup-row-counts.sql` and save the result as
   `counts-before.json` in the backup folder.
2. In one PowerShell window, from the release worktree:

```powershell
$backup = "C:\clickai-backups\$(Get-Date -Format yyyyMMdd-HHmm)"; New-Item -ItemType Directory $backup
```

```powershell
$db = Read-Host "Production connection string"
```

```powershell
npx -y supabase@2.120.0 db dump --db-url $db -f "$backup\roles.sql" --role-only
```

```powershell
npx -y supabase@2.120.0 db dump --db-url $db -f "$backup\schema.sql"
```

```powershell
npx -y supabase@2.120.0 db dump --db-url $db -f "$backup\data.sql" --use-copy --data-only -x "storage.buckets_vectors" -x "storage.vector_indexes"
```

```powershell
npx -y supabase@2.120.0 db dump --db-url $db -f "$backup\history_schema.sql" --schema supabase_migrations
```

```powershell
npx -y supabase@2.120.0 db dump --db-url $db -f "$backup\history_data.sql" --use-copy --data-only --schema supabase_migrations
```

```powershell
Remove-Variable db
```

```powershell
Get-FileHash "$backup\*.sql" -Algorithm SHA256 | Format-Table Hash, Path
```

3. Run the row counts again. A difference from step 1 in a table that matters means traffic wrote
   during the dump: note it, or repeat.
4. Stop if any command failed, a file is empty, or `data.sql` has no rows for `auth.users`,
   `public.organizations` or `public.phone_numbers`.
5. Record the folder, time, file sizes and checksums outside the folder. Make a second, encrypted copy
   on another device.

## Part B: restore rehearsal (on this computer only)

Restores into a throwaway local Supabase in Docker. **No Supabase project is created and production is
not contacted.** Container name below assumes the folder name shown.

1. A blank local stack, away from the repository (so that no repository migration is applied to it):

```powershell
$work = "C:\clickai-backups\clickai-restore-rehearsal"; New-Item -ItemType Directory $work
```

```powershell
npx -y supabase@2.120.0 init --workdir $work
```

Set `major_version` under `[db]` in `$work\supabase\config.toml` to production's major version
(`server_version` in the row counts). Then:

```powershell
npx -y supabase@2.120.0 start --workdir $work
```

2. Restore, in the order Supabase documents:

```powershell
$c = "supabase_db_clickai-restore-rehearsal"; docker cp $backup "${c}:/tmp/restore"
```

```powershell
docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres --single-transaction -v ON_ERROR_STOP=1 -f /tmp/restore/roles.sql -f /tmp/restore/schema.sql -c "SET session_replication_role = replica" -f /tmp/restore/data.sql
```

```powershell
docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres --single-transaction -v ON_ERROR_STOP=1 -f /tmp/restore/history_schema.sql -f /tmp/restore/history_data.sql
```

A failure changes nothing (one transaction). Supabase documents fixes for ownership and
`cli_login_postgres` role errors: apply them to a **copy** of the file, record each, and start again.
An error not explained there fails the rehearsal.

3. Compare:

```powershell
docker cp docs/backup-row-counts.sql "${c}:/tmp/counts.sql"
```

```powershell
docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres -At -f /tmp/counts.sql
```

`public` and `supabase_migrations` counts and the latest migration equal `counts-before.json`, and
`auth.users` and `auth.identities` too. Other `auth` tables may differ with the local auth version:
explain each.

4. Rehearse the release on this copy of production. Get the local system identifier:

```powershell
$id = docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres -At -c "select system_identifier from pg_control_system()"
```

Build local gate scripts (**never into `docs/`**) for `20261208090000`, `20261209090000`,
`20261209100000` and `20261210090000`, one command each:

```powershell
node scripts/build-gate-outbound-package.mjs 20261208090000 --system-id $id --database postgres --out "$backup\gates"
```

(Create `$backup\gates` first.) For each version in order: type the approval phrase into the local
execute script, copy it in, run it, then copy and run its verify script the same way **without**
`--single-transaction`.

```powershell
docker cp "$backupgatesgate-outbound-execute-20261208090000.sql" "${c}:/tmp/gate.sql"
```

```powershell
Measure-Command { docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres --single-transaction -v ON_ERROR_STOP=1 -f /tmp/gate.sql | Out-Host }
```

Expect `"existing_data_unchanged": true` and `"all_pass": true`. Record each duration: it is the best
estimate of how long production tables stay locked. Then run `docs/production-readonly-checks.sql`
(`expected_system_identifier` is false here, as it should be), and finally the four rollback scripts
newest first with `ROLL BACK <version>`.

5. Clean up (removes the local copy of the data):

```powershell
npx -y supabase@2.120.0 stop --no-backup --workdir $work
```

Delete `$work` and `$backup\gates`. Keep or delete the dump as decided above.

### Pass criteria

All of: restore without unexplained errors; counts match; four applies and verifies pass; durations
recorded and acceptable; four rollbacks pass. Record the date, backup checksums, result and anything
changed to make it work.

## Restoring production (last resort, not rehearsed)

A restore loses every write after the dump and does not undo calls, Sarvam changes or payments. It is
**not** part of the rollback plan. There is no tested procedure for restoring over the live project:
part B only proves that the files can be restored. If it is ever needed: stop writes first (emergency
stop, background jobs disabled, the site's traffic considered), take a dump of the damaged state, and
decide the method with the owner and Supabase support (a dashboard restore where the plan offers one,
or a restore into another database). Do not run the part B commands against production.
