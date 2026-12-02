# Production backup and restore rehearsal

Written 2026-11-28, updated 2026-12-02 after the practice run (R1 and R2 below). Part of
`production-deployment-runbook.md`, step 5. Each part needs the owner's approval at the time.

## Where things stand

- On 2026-11-27 and again on 2026-12-02 the Management API listed **no backup** and point-in-time
  recovery **off** (`walg_enabled` true, `backups` empty). Session notes say the project is on the Free plan.
- **2026-12-02, R1 and R2 passed** (results below): a practice dump of production, restored locally,
  matched production exactly, and the four release migrations were applied, rolled back and applied
  again on it. That proved the procedure. **R4 passed the same day**: release-day dump `release-20261202-1318`,
  restored locally and checked (evidence `r4-restore-evidence-20261202`); its schema is byte-identical to R1's.
- Older manual dump: `C:\Users\chdha\clickai-backups\clickai-prod-2026-12-01-pre-razorpay.dump`
  (2026-12-01 15:30 UTC, before `20261207090000`; `pg_dump` custom format; SHA-256 starts `89E2B844`).
  Never restored and older than Razorpay: not used for anything.
- Supabase's documentation (read 2026-11-28) offers daily backups on Pro and higher plans, and
  recommends that Free projects export with `supabase db dump`.
- Options: (a) change plan, wait for a backup to be listed **and** still do part A before the
  migrations; or (b) part A alone. A backup that was never restored does not count: do part B either
  way.

```powershell
npx -y supabase@2.120.0 backups list --project-ref eorazvlmqwunmhwviocn
```

## Order

| Step | What                                                                                                                  | Touches production     | Status                                          |
| ---- | --------------------------------------------------------------------------------------------------------------------- | ---------------------- | ----------------------------------------------- |
| R1   | Part A, a **practice** dump, on any quiet day                                                                         | reads only (`pg_dump`) | **passed 2026-12-02**                           |
| R2   | Part B on that dump: restore, counts, foreign keys, privileges, the four gates applied, verified, rolled back, again  | no                     | **passed 2026-12-02**                           |
| R3   | Fix what R1/R2 found (this document, the checklist), then CI and preflight on the new commit                          | no                     | **done** (`7deed55`, CI green)                  |
| R4   | Release day, in the quiet period: part A again, then part B steps 1–5 on it (restore and checks) before any migration | reads only             | **passed 2026-12-02** (`release-20261202-1318`) |
| R5   | Only then the runbook's migration steps                                                                               | yes                    | open                                            |

Every step needs the owner's approval before it runs.

## Results of the practice run (2026-12-02)

Evidence (outside the repository, with its own `SHA256SUMS.txt`):
`C:\Users\chdha\clickai-backups\r2-evidence-20261202` (`RESULTS.md`, logs, local gates, stack config).
Added later under `SHA256SUMS-addendum-r3.txt`, the original manifest unchanged: `scripts\` (the exact
R1 dump script and the two checkers used, with a README on how each was run) and `guard-test\` (the
production guard of `docs/backup-restore-default-privileges.sql`, tested below).

**R1, dump** (`C:\Users\chdha\clickai-backups\practice-20261202-1121`, session pooler, about 5 minutes):

| File                 | Bytes      | SHA-256 starts |
| -------------------- | ---------- | -------------- |
| `roles.sql`          | 370        | `168A95A9`     |
| `schema.sql`         | 323,647    | `72FB254A`     |
| `data.sql`           | 16,483,723 | `9995B15F`     |
| `history_schema.sql` | 887        | `18B99FBB`     |
| `history_data.sql`   | 514,965    | `B269E681`     |

All checksums re-verified independently and again after every R2 step. PostgreSQL 17.6, latest
migration `20261207090000`, 87 history rows, 103 tables counted. Between the before and after counts
only `public.jobs` changed (+4, the per-minute job runner); the dump holds the after state. pg_dump warned
about circular foreign keys (`call_logs` ↔ `campaign_contacts`, and `whatsapp_messages` to itself): expected
for a data-only dump, handled by `session_replication_role = replica` (step 3), never by dropping constraints.

**R2, restore** (Supabase CLI 2.120.0, PostgreSQL image 17.11.0.004):

- Restore 2.3–2.4 s, history 1.0 s, 0 errors, 0 warnings (after the three fixes in part B).
- Counts: 102 of 102 tables equal; `auth.schema_migrations` checked separately: 85 = 85.
- Foreign keys: 179 checked, 0 orphans, all validated (181 after the release migrations).
- Privileges: with step 2b, a `db dump` of the restored copy is **byte-identical** to production's
  `schema.sql` (426 privilege lines; 10 grants to `anon` in both). Without it the copy had 378 extra
  grants (145 to `anon`).

**R2, gates** (local copies for the local system identifier; each about 1 s including Docker start-up):

| Gate             | Apply / verify | Rollback (newest first) | Apply again / verify |
| ---------------- | -------------- | ----------------------- | -------------------- |
| `20261208090000` | 1073 / 1003 ms | 1047 ms                 | 1087 / 970 ms        |
| `20261209090000` | 1025 / 978 ms  | 1025 ms                 | 1051 / 993 ms        |
| `20261209100000` | 1052 / 1018 ms | 1038 ms                 | 1104 / 975 ms        |
| `20261210090000` | 992 / 990 ms   | 1013 ms                 | 1005 / 994 ms        |

Every apply and rollback reported `existing_data_unchanged: true`, every verify `all_pass: true`. After the
rollbacks: history back to `20261207090000`, all 103 table counts unchanged, schema structurally identical
to production's. After applying again: recorded md5s `f3b6c6fd…`, `c9244d79…`, `05917e4d…`, `db179b3b…`
match the gates; the read-only checks show the outbound guard (10 triggers), 0 bridge tokens, 0 mapping
differences. The first attempt at `20261210090000` was refused (`NOT_APPROVED`) because the runner sent
the short phrase; the gate requires `APPLY 20261210090000 AFTER THE NEW WORKER SERVES ALL TRAFFIC`.

## What a database dump does not contain

| Not in the dump                                                             | Keep it by                                                         |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Worker secrets and variables                                                | the owner's password manager; never next to the dump               |
| `GOOGLE_CALENDAR_`, `INSTAGRAM_` and `RAZORPAY_CREDENTIAL_ENCRYPTION_KEY`   | same: without them the encrypted columns of a restore are unusable |
| Auth settings, API keys, Realtime and project settings, database extensions | note them from the dashboard                                       |
| Storage objects (the application code uses no storage bucket)               | download separately if the dashboard shows any                     |
| Custom role passwords                                                       | reset after a restore                                              |
| `auth.schema_migrations` and `storage.migrations` rows                      | not needed: the auth and storage services write their own          |
| Sarvam agents and deployments, Vobiz and Cloudflare configuration           | their consoles; a database restore does not rewind them            |

## Rules for the files

- They hold customer data and credentials in encrypted and plain columns. Store them **outside the
  repository and outside any synced folder** (OneDrive, Dropbox), on an encrypted disk.
- Never commit, attach, upload or paste them. Never put the connection string or database password in
  a file or a chat.
- Decide how long to keep them and delete them then.

## Part A: take the backup

Needs: Docker Desktop running; the database password (dashboard → Connect). The session pooler
(`aws-0-ap-south-1.pooler.supabase.com:5432`, user `postgres.eorazvlmqwunmhwviocn`) worked on
2026-12-01 and 2026-12-02. Use `--db-url` as below, **not** `--linked` (which creates a temporary login
role). Quiet period: the files are separate dumps, so writes between them can differ.

1. Row counts before, in the dashboard SQL editor (`docs/backup-row-counts.sql`, saved as
   `counts-before.json` in the backup folder), or with `psql` from Docker (`postgres:18` image,
   `PGPASSWORD` and `PGSSLMODE=require` in the environment, never on the command line). The R1 run did
   the second inside the same script as the dumps: `scripts\r1-practice-dump.ps1` in the evidence
   folder (no password in it; the owner types it into its hidden prompt).
2. In one PowerShell window, from the release worktree, outside the repository and OneDrive:

```powershell
$backup = "C:\Users\chdha\clickai-backups\$(Get-Date -Format yyyyMMdd-HHmm)"; New-Item -ItemType Directory $backup
```

Type the connection string or password into the hidden prompt yourself (never paste it into a chat or
a file; type rather than paste if pasting into the prompt does not work, as on 2026-12-01):

```powershell
$db = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host "Production connection string" -AsSecureString)))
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
Get-FileHash "$backup\*.sql", "$backup\*.json" -Algorithm SHA256 | ForEach-Object { "{0}  {1}" -f $_.Hash, (Split-Path $_.Path -Leaf) } | Set-Content -Encoding ASCII "$backup\SHA256SUMS.txt"
```

3. Run the row counts again (`counts-after.json`). A difference from step 1 in a table that matters
   means traffic wrote during the dump: note it, or repeat. `public.jobs` grows every minute: expected.
4. Stop if any command failed, a file is empty, or `data.sql` has no rows for `auth.users`,
   `public.organizations` or `public.phone_numbers`. The circular foreign-key warnings are expected.
5. Recompute every checksum independently. Record the folder, time, file sizes and checksums outside the
   folder. Make a second, encrypted copy on another device.

Note: the dump commands carry the connection string on their own command line while they run (visible
in this computer's process list). Run them on a computer only you use.

## Part B: restore rehearsal (on this computer only)

Restores into a throwaway local Supabase in Docker. **No Supabase project is created and production is
not contacted.** Other local Supabase stacks keep running: this one gets its own name and ports, and is
only ever started and stopped with `--workdir` pointing at its own folder.

1. A blank local stack, away from the repository (so that no repository migration is applied to it):

```powershell
$work = "C:\Users\chdha\clickai-backups\clickai-restore-rehearsal"; New-Item -ItemType Directory $work
```

```powershell
npx -y supabase@2.120.0 init --workdir $work
```

In `$work\supabase\config.toml`: `project_id = "clickai-restore-rehearsal"`, every `543xx` port changed to
an unused range (`573xx` on 2026-12-02), and `major_version = 17` under `[db]` (production's major
version, `server_version` in the counts).

**Auth and storage versions.** CLI 2.120.0 starts auth `v2.197.0` and storage `v1.79.36`, older than
production: the restore fails on four auth columns (`custom_oauth_providers.client_auth_method` and
`client_assertion_audience`, `one_time_tokens.link_token_hash`, `saml_providers.dedicated_scope`) and two
storage tables (`bucket_lifecycle_states`, `lifecycle_abandoned_artifacts`). Pin newer versions for this
stack only, in its own `supabase\.temp` (the CLI reads these files; the project's CLI version is not
changed). On 2026-12-02 these matched production:

```powershell
Set-Content -NoNewline -Encoding ASCII "$work\supabase\.temp\gotrue-version" "v2.199.0"
```

```powershell
Set-Content -NoNewline -Encoding ASCII "$work\supabase\.temp\storage-version" "v1.103.0"
```

```powershell
npx -y supabase@2.120.0 start --workdir $work -x studio,imgproxy,edge-runtime,logflare,vector,mailpit,postgres-meta,supavisor
```

Before restoring, check: `auth.schema_migrations` has as many rows as production's (`counts-after.json`;
85 with `v2.199.0`), and every `auth.` and `storage.` table and column of `data.sql` exists locally
(`scripts\copy-column-check.mjs` in the evidence folder, run as its README says: only `auth.` and
`storage.` lines count before the restore). If production moved on, take the versions the newest
Supabase CLI pins and check again. Never skip a table.

2. Prepare two files (copies; the backup itself is never edited):
   a. `roles.local.sql`: `roles.sql` without the line
   `GRANT SET ON PARAMETER "log_min_messages" TO "supabase_realtime_admin";` (it needs a superuser,
   and the local stack already has exactly that grant: check `pg_parameter_acl` first).
   b. `docs/backup-restore-default-privileges.sql`: the local stack's default privileges grant ALL on new
   tables, functions and sequences in `public` to `anon`, `authenticated` and `service_role`;
   production's do not. Run before `schema.sql`, it revokes them, and `schema.sql` then sets
   production's own. Without it the restored copy has 378 grants production does not have (145 to
   `anon`). It starts with a guard that refuses production's system identifier, so on production it
   stops before any statement (tested 2026-12-02: refused with nothing changed when pointed at a
   database's own identifier; on the local stack it ran and the resulting schema, privileges included,
   was byte-identical to production's).

```powershell
$c = "supabase_db_clickai-restore-rehearsal"; docker cp $backup "${c}:/tmp/restore"
```

```powershell
docker cp "$work\roles.local.sql" "${c}:/tmp/restore/roles.local.sql"; docker cp docs\backup-restore-default-privileges.sql "${c}:/tmp/restore/default-privileges.sql"
```

3. Restore, in one transaction each:

```powershell
docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres --single-transaction -v ON_ERROR_STOP=1 -f /tmp/restore/roles.local.sql -f /tmp/restore/default-privileges.sql -f /tmp/restore/schema.sql -c "SET session_replication_role = replica" -f /tmp/restore/data.sql
```

```powershell
docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres --single-transaction -v ON_ERROR_STOP=1 -f /tmp/restore/history_schema.sql -f /tmp/restore/history_data.sql
```

A failure changes nothing (one transaction). Any other error: stop, explain it, fix it in a **copy**,
record it, and start again from a fresh stack (`stop --no-backup`, `start`). An unexplained error fails
the rehearsal.

4. Compare counts:

```powershell
docker cp docs/backup-row-counts.sql "${c}:/tmp/counts.sql"
```

```powershell
docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres -At -f /tmp/counts.sql
```

Every table equal to `counts-after.json`, and the latest migration. `auth.schema_migrations` is **not**
part of this comparison (the dump leaves it out; the local auth service writes its own): check it
separately in step 1, where its row count must equal production's.

5. Integrity and privileges:

```powershell
docker cp docs/backup-fk-orphan-check.sql "${c}:/tmp/fk.sql"
```

```powershell
docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres -q -f /tmp/fk.sql
```

It prints one line per foreign key (public, auth, storage) and a summary: **failing 0** is required,
including the three circular ones (179 keys on 2026-12-02). Then dump the restored schema the same
way as part A and compare it with the backup's:

```powershell
npx -y supabase@2.120.0 db dump --local --workdir $work -f "$work\schema-restored.sql"
```

```powershell
fc.exe /b "$backup\schema.sql" "$work\schema-restored.sql"
```

Required: no differences (it was byte-identical on 2026-12-02). Any difference in a `GRANT`, `REVOKE`
or `ALTER DEFAULT PRIVILEGES` line, and any grant to `anon` that production does not have, fails the
rehearsal.

6. Rehearse the release on this copy of production. Get the local system identifier (it must not be
   production's `7678069749886157684`):

```powershell
$id = docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres -At -c "select system_identifier from pg_control_system()"
```

Build local gate scripts (**never into `docs/`**) for `20261208090000`, `20261209090000`,
`20261209100000` and `20261210090000`, one command each:

```powershell
node scripts/build-gate-outbound-package.mjs 20261208090000 --system-id $id --database postgres --out "$work\gates"
```

For each version in order: put the approval phrase into a **copy** of the local execute script
(`APPLY <version>`, but `APPLY 20261210090000 AFTER THE NEW WORKER SERVES ALL TRAFFIC` for the last one, as
each script's header states), copy it in, run it, then copy and run its verify script the same way
**without** `--single-transaction`.

```powershell
docker cp "$work\gates\gate-outbound-execute-20261208090000.sql" "${c}:/tmp/gate.sql"
```

```powershell
Measure-Command { docker exec -e PGPASSWORD=postgres $c psql -h 127.0.0.1 -U postgres -d postgres --single-transaction -v ON_ERROR_STOP=1 -f /tmp/gate.sql | Out-Host }
```

Expect `"existing_data_unchanged": true` and `"all_pass": true`. Record each duration: it is the best
estimate of how long production tables stay locked. Then run `docs/production-readonly-checks.sql`
(`expected_system_identifier` is false here, as it should be), then the four rollback scripts newest
first with `ROLL BACK <version>`, check counts and schema against step 4/5 again, then apply all four
again with their verifies.

7. Preserve the evidence (logs, counts, timings, the local stack's `config.toml` and `.temp` pins)
   outside `$work`, with checksums. Then clean up (removes the local copy of the data):

```powershell
npx -y supabase@2.120.0 stop --no-backup --workdir $work
```

Check with `docker ps -a` and `docker volume ls` that nothing named `clickai-restore-rehearsal` is left
(other stacks' containers stay), then delete `$work`. Keep or delete the dump as decided above.

### Pass criteria

All of: restore without unexplained errors; counts match (`auth.schema_migrations` separately); 0
orphaned foreign keys; restored schema identical to the backup's, privileges included; four applies and
verifies pass; durations recorded and acceptable; four rollbacks pass and leave counts and schema as
before; four applies again pass. Record the date, backup checksums, result and anything changed to make
it work.

## Restoring production (last resort, not rehearsed)

A restore loses every write after the dump and does not undo calls, Sarvam changes or payments. It is
**not** part of the rollback plan. There is no tested procedure for restoring over the live project:
part B only proves that the files can be restored. If it is ever needed: stop writes first (emergency
stop, background jobs disabled, the site's traffic considered), take a dump of the damaged state, and
decide the method with the owner and Supabase support (a dashboard restore where the plan offers one,
or a restore into another database). Do not run the part B commands against production. A restore into
a fresh Supabase project would need the same default-privilege step (2b) and the same privilege
comparison (5) before anyone uses it.
