# Production deployment runbook: automated Voice AI provisioning

Written 2026-11-27, revised 2026-11-28. **Not executed.** Release of
`feature/provisioning-phase4-master-agent` to the Worker `klyro` and Supabase project
`eorazvlmqwunmhwviocn`, with four migrations (`production-migration-checklist.md`). Production state
below is per repository documents and session notes, except the Cloudflare, GitHub and backup facts
read on 2026-11-27; steps 1 to 4 confirm it. Findings referred to as H, M, L are in
`pre-deployment-readiness-audit.md`. Companions: `pre-deployment-readiness-checklist.md` (tick before
step 6), `production-backup-and-restore-rehearsal.md` (step 5), `number-and-customer-safety.md`
(what operators will notice). Where an older document disagrees, this one applies.

**Every step that changes production needs the owner's approval at the time.** Stop at the first
unexpected result.

Never: merge to `main`, `supabase db push`, `wrangler deploy`, `wrangler rollback`, `nitro deploy` or
`wrangler triggers deploy`, deploy a version prohibited by step 15, rewrite pushed git history, change
payment enforcement, outbound switches or environment variables, touch Smile Dental or Smile Dental 1
outside the approved tests, buy a number, activate a campaign, or start or retry a Cloudflare build.
The hex-named binding (Appendix A2) was deleted on 2026-12-02, but versions older than `8d829f5b` still
carry it: never run `wrangler secret list` or `versions view` unfiltered. Never use `supabase db query --linked` as a read-only check (step 4).

## 0. Blockers to settle before starting

| #   | Blocker                                                                                                                                                                                                                   | Needed                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| B1  | **Held** since 2026-11-27: automatic builds are disabled for `klyro`, so a push to `main` or a Lovable publish no longer deploys. Since 2026-12-01 `main` (`67d6614`) is the live code.                                               | Keep disabled; never start or retry a build by hand (step 2).                                                           |
| B2  | The Supabase Management API lists **no backup** and point-in-time recovery **off** (2026-11-27, again 2026-12-02). Settled for this release on 2026-12-02: release-day dump `release-20261202-1318` taken (R4) and restored locally, identical to production. Its second, encrypted copy on another device is postponed (owner); it exists on the internal disk only. | A restorable backup before the first migration (step 5).                                                                |
| B3  | Step 4 read again on 2026-12-02 (after the Razorpay release): every required value holds, the four release migrations are unapplied (result kept outside the repository). Earlier read 2026-11-27: history ended at `20261203090000` with the expected versions (since 2026-12-01 it ends at `20261207090000`, Razorpay; the four release migrations were renumbered to follow it), no mapping difference or cross-customer link, and the three migrations' starting conditions hold.                         | Rerun step 4 on the day. That read did not cover `20261209100000`.                                                      |
| B4  | Nothing has run against real Sarvam or Vobiz (H5).                                                                                                                                                                        | Supervised tests (steps 11 to 13) before any customer is onboarded; each needs approval, a spare number and real calls. |
| B5  | Payment eligibility for **submitting** a setup is undecided: with enforcement off (today) submission does not require payment; with it on, a paid `setup_paid` customer cannot submit without an entitlement or override. | Owner decision. Does not block deploying; do not change enforcement during the release.                                 |
| B6  | Campaign dispatch was switched **off** on 2026-11-27 12:31 UTC (Appendix A1). The pilot call list is still off, and Smile Dental's number is enabled for outbound.                                                        | Keep dispatch off until the release is verified; switching it on is a separate approval.                                |
| B7  | Settled 2026-12-02 10:10 UTC: the hex-named secret (most likely an Exotel credential typed as a name) was **permanently deleted** in the dashboard (owner-approved), which deployed `8d829f5b` (Appendix A2). Versions before it still carry it. | Done (Exotel lists no API key to revoke). Never roll back to a version before `8d829f5b` (step 15). |
| B8  | Settled 2026-12-02 for `b6c06b0`: pushed, CI green, preflight accepted. Any later commit (these documents included) is a new release commit: CI and preflight again. | Step 1, each action approved.                                                                                           |
| B9  | After step 8 no earlier Worker version may be deployed. The only fallbacks are the reduced versions S1 and S0 of this release (step 15); there is no full-function rollback.                                              | The owner accepts this before step 8; S1 and S0 are uploaded and checked (steps 6 and 9b).                              |

## 1. Release branch and commit

The release branch is **`feature/provisioning-phase4-master-agent`**. State on 2026-12-02:

| Commit    | What it is                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| `67d6614` | `main` on GitHub = the live code: `b60b77f`'s provisioning code plus Razorpay (`klyro` `93d8e40b` 2026-12-01; since 2026-12-02 the same code as `8d829f5b`, B7 removed) |
| `b60b77f` | the provisioning build that went live 2026-11-25 (still a required ancestor in the preflight)                |
| `f283458` | head of `feature/automated-voice-provisioning` and `feature/provisioning-defect-fixes` on GitHub             |
| `4acfdf7` | the safety release before `main` was merged in                                                               |
| `b6c06b0` | release branch head on GitHub: `4acfdf7` + `main` (`a7f97b9`) + migrations renumbered to `20261208`–`10`; CI green, preflight accepted |

A documentation commit after `b6c06b0` becomes the release commit: push it, wait for green CI and run the
preflight again. Do **not** release `feature/automated-voice-provisioning` (it lacks the safety work),
`main`, `4acfdf7` or anything older. `chore/remove-exotel` is not part of this release.

Each of 1a and 1b needs approval. Since 2026-12-02 run them in **`.claude/worktrees/provisioning-on-main`**:
its local branch `release/provisioning-on-main` holds the release (`b6c06b0` and later) and is pushed to
the remote branch **`feature/provisioning-phase4-master-agent`**, the one the preflight checks. Do **not**
use the old worktree `.claude/worktrees/phase4-master-agent`: its local branch stops at `4acfdf7`, behind
the remote branch, and it holds an outdated uncommitted copy of the checklist. Committing or pushing
from there would fork or rewind the release.

### 1a. Commit

```powershell
git branch --show-current
```

```powershell
git status --short
```

The branch must be `release/provisioning-on-main`, and `git status -sb` must show it neither behind
nor diverged from `origin/feature/provisioning-phase4-master-agent`. Read every listed path: no `.env`,
secret or unrelated file.

Last, when no file will change again, write the release manifest: one hash for every file the release
is made of (application, server, voice agent, fallbacks, scripts, migrations, gate and rollback SQL,
build configuration). Read its diff: every file listed as new or changed must be one you reviewed.
Writing it is what approves the content, so never run it to silence a refusal you have not understood.

```powershell
node scripts/ops/release-manifest.mjs write
```

`scripts/ops/release-sql.json` lists every SQL statement the migrations, rollbacks and gates may run.
It is committed already. Only after an intended SQL change (and regenerated gates), run
`node scripts/ops/release-sql.mjs write`, read its diff line by line, then write the manifest again.
An intended change to a pinned safeguard or fallback also needs its new hash in
`release-code.mjs` (`node scripts/ops/release-code.mjs hashes`) or `release-fallbacks.mjs`.

```powershell
git add -A
```

```powershell
git commit
```

Never amend, squash or rebase a pushed commit (Lovable).

### 1b. Push the branch (not `main`)

Confirm step 2 first. A push of this branch deploys nothing while builds are as described there.

```powershell
git push origin HEAD:refs/heads/feature/provisioning-phase4-master-agent
```

It must be a fast-forward (the remote branch's head is an ancestor of `HEAD`). Never `--force`: if the
push is refused, stop and find out why.

### 1c. CI, then check the commit

- On GitHub, the `Test` run **and** the `Voice agent` run for the pushed commit are green.
- Write the full commit id down outside the repository (a commit cannot name itself). It is
  `<RELEASE>` below.
- Make a clean worktree at it; steps 6, 7 and 10 run there:

```powershell
git worktree add --detach ..\release-clickai feature/provisioning-phase4-master-agent
```

```powershell
cd ..\release-clickai
```

Install the dependencies there first (the preflight reads the code with them and runs the safety
tests):

```powershell
bun install --frozen-lockfile
```

```powershell
npm ci --prefix services/voice-agent
```

The preflight starts Workers in the Cloudflare Workers runtime on this machine, one pinned version of
it. Fetch it once (a download from the npm registry into npm's cache; it must print
`workerd 2026-11-23`). Without it the preflight refuses:

```powershell
npx -y workerd@1.20261123.1 --version
```

```powershell
node scripts/ops/release-preflight.mjs release (git rev-parse HEAD)
```

It must print `Release commit accepted` for `<RELEASE>` (about two minutes). It refuses:

- a commit that is not the pushed head of the release branch, a dirty tree, files hidden from
  `git status` or ignored files among the sources, a `main` that is not contained in it (someone
  pushed to `main`: stop and re-test), or missing ancestors;
- no manifest, or any protected file changed, added or removed since it was written;
- other pending migrations, a missing or extra gate or rollback file, any SQL statement that is not in
  the documented list, a gate that is not what the generator writes, and a weakened database, history or
  approval guard (approvals are committed empty);
- a dial, campaign dispatch, resume, deployment creation, hold or closed-customer safeguard that is
  not the reviewed code at the reviewed place, or a new place that can call the provider;
- fallbacks that differ from the reviewed ones, or that let anything through when run locally;
- a removed or changed refusal of Sarvam-paced campaign start, resume or cohort upload, a new caller
  of one, or any change to the tests that prove them;
- any safety test that fails, is skipped or has been removed.

It does not run the PostgreSQL tests or check CI.

## 2. Hold the `main` deployment mechanisms (done 2026-11-27; verify)

### What deploys `klyro`

| Trigger                                                                                                                                                               | State on 2026-11-27                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Cloudflare Workers Builds: push to `main` of `dhanushchebrolu/business-voice-ai` (Lovable publishes by pushing there), then `bun run build` and `npx wrangler deploy` | **disabled** about 12:42 UTC                         |
| Builds for preview (non-production) branches; their command is `versions upload`, which does not deploy                                                               | off, unchanged                                       |
| Deploy hooks                                                                                                                                                          | none defined                                         |
| GitHub Actions (`test.yml`, `voice-agent.yml`)                                                                                                                        | test only, no deploy                                 |
| Other Workers or projects                                                                                                                                             | only `clickai-staging`, with no repository connected |
| **Still possible by hand:** a build started or retried in the dashboard, `wrangler deploy`, `versions deploy`, a secret or variable change                            | not blocked                                          |

### The change

Dashboard → Workers & Pages → `klyro` → Settings → Builds → **Production** tab → **Disable builds** on,
then Save. Nothing else was changed. Cloudflare's own description: "Pushes to the production branch
don't start builds. Manual builds and deploy hooks still work." The live version, script, bindings,
plain values, compatibility date, cron and domains were the same before and after.

Not tested: no push was made to `main` to prove it, because that changes `main`.

### Verify (before the release and after any push to `main`)

1. The switch reads **on** after reloading the page.
2. `npx wrangler deployments status --name klyro` shows the expected version.
3. A new `main` commit on GitHub shows **no** `Workers Builds: klyro` check.

### Do not

- Press **Retry build** or start a manual build: it deploys `main` or an older commit, and
  `wrangler deploy` would replace the newer live code at once. After step 8 that is a prohibited
  rollback (step 15).
- Add a deploy hook.

### Recovery (turn automatic deployment back on)

Only after `main` contains `<RELEASE>` and all four migrations are applied, as a separate approval.
Check with `node scripts/ops/release-preflight.mjs rollback <main-commit> <RELEASE>`.

1. Same page: **Disable builds** off, then Save.
2. Confirm the settings it restores: production branch `main`; build command `bun run build`; deploy
   command `npx wrangler deploy`; root directory `/`; include paths `*`; no exclude paths; API token
   `ai-blaze build token`; build variables `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`
   (encrypted); build cache off. The branch, commands, root directory and variable names reappeared
   when the switch was previewed off without saving; the other settings were read before the change.
3. Cloudflare documents that saved build settings apply to the next build: from then on a push to
   `main` builds and deploys.

On 2026-11-27 this page once showed "Error fetching GitHub User or Organization details. This may
cause deployments to fail." Check the GitHub connection before relying on builds again.

Releasing from the feature branch leaves `main` older than production, so keep builds disabled until
then.

## 3. Verify the production environment (read only)

```powershell
npx wrangler deployments status --name klyro
```

```powershell
npx wrangler secret list --name klyro | ForEach-Object { $_ -replace '[0-9a-fA-F]{32,}', '<hidden>' }
```

```powershell
npx wrangler versions list --name klyro
```

The filter only protects the screen: Wrangler also writes the full response to its debug log in
`~/.wrangler/logs`. `versions view` prints plain-text values (including the call allowlist): never
share its raw output.

- Live version since 2026-12-02 10:10:01 UTC: `8d829f5b-209e-48cc-822c-76640cf52660`, made by the
  dashboard's "Delete & Deploy" of the B7 secret (Appendix A2). It is `93d8e40b` (the build of `main`
  `67d6614`, live since 2026-12-01 17:02 UTC) minus that one secret: same script etag and handlers, same
  plain-text values, same runtime. Before them: `1ae64e26-ee8a-4366-bbcb-530c6cc81375` (the `b60b77f`
  build plus the Razorpay key) and `109bb657-a7f9-408e-873a-2339771a38b9`. Record the **full** ID
  actually shown as `<LIVE>`. It is for comparison and the record: **after step 8 it must not be
  deployed again** (step 15).
- **Never roll back to `93d8e40b`, `1ae64e26` or any older version**, before or after the release: they
  still carry the B7 secret. There is no earlier version to return to before step 8.
- Bindings: 30 on 2026-11-27; 31 from 2026-12-01 (`RAZORPAY_CREDENTIAL_ENCRYPTION_KEY` added); **30**
  since 2026-12-02 (B7 removed, nothing added). Compatibility date `2026-09-16`.
- Listed: `CAMPAIGN_DISPATCH_ENABLED` (set to `false`) and `OUTBOUND_PILOT_RESTRICTION` (Appendix A1;
  values cannot be read back) and the plain-text `SARVAM_OUTBOUND_TEST_ALLOWLIST`.
- Not listed: `OUTBOUND_CALLING_DISABLED`, `KLYRO_DISPATCH_MODE` (no code reads it),
  `VOICE_AGENT_OUTBOUND_ENABLED`, `LOVABLE_CRON_SECRET` (the dispatch cron route then answers 500).
- `node scripts/ops/klyro-cron.mjs status` (read only) shows `["* * * * *"]`.
- Anything else different: stop. Change nothing during the release.

## 4. Read-only compatibility checks

Run `docs/production-readonly-checks.sql` in the Supabase dashboard SQL editor of project
`eorazvlmqwunmhwviocn` (it shows the result row; used on 2026-11-27). Do **not** use `supabase db query --linked`:
without a database password, version 2.120.0 first asks Supabase to create a temporary login role
with write rights, although the query does not use it.

Save the output outside the repository (it holds customer IDs). Continue only if:

| Field                                                                          | Required                                                                                 |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `identity.expected_system_identifier`                                          | `true`                                                                                   |
| `identity.latest_migration`                                                    | `20261207090000`                                                                         |
| `identity.recent_versions`                                                     | every file from `20261123090000` to `20261207090000`, nothing else                       |
| `switches`                                                                     | record; `billing.payment_required` unchanged from what the owner expects (off per notes) |
| `bridge_tokens.live`                                                           | `0` (otherwise they will be revoked; agree first)                                        |
| `multiple_receptionists`, `shared_agent_ids`, `deployments_on_several_numbers` | empty                                                                                    |
| `open_provisioning_jobs`                                                       | each one understood                                                                      |
| `campaigns.dialled_when_switch_on`, `outbound_calls_unfinished`                | `0`, or each one understood and paused before Appendix A1                                |
| `campaigns.running_or_scheduled`                                               | `0`                                                                                      |
| `outbound_guard`                                                               | `dial_column` false, `triggers` 0                                                        |
| `identity.server_version`                                                      | record (the restore rehearsal needs the same major version)                              |

Review, do not "fix":

- `multiple_businesses`, `duplicate_setup_records`: left as they are by the release.
- `business_without_receptionist`: these customers are sent back to the wizard by the new build.
  Check the list with the owner, especially if it includes a protected customer.
- `live_mapping_differences`: run **no** provisioning action, agent registration or payment-triggered
  step for these customers: it can change the live deployment (M3).
- `outbound_agents`: a confirmed one keeps dialling; re-confirming a new version needs the recovery
  action (H2, see `voice-ai-provisioning-workflow.md`).
- `campaigns.with_provider_campaign` above 0: do not resume them (L1).
- `protected_fingerprints`: keep for steps 9, 10 and 14.
- `closed_customer_numbers`: lines of customers closed earlier, which may still answer. Keep the
  list for step 9.

## 5. Backup and restore rehearsal

Follow `production-backup-and-restore-rehearsal.md`. **No migration before** a backup of that day
exists and the restore rehearsal, including the four migrations on the restored copy, has passed.
The procedure itself passed a practice run on 2026-12-02 (R1, R2: restore identical to production,
privileges included; four gates applied, rolled back and applied again). On the release day (R4) the
fresh backup is restored and checked (part B steps 1–5) before step 7.

- Record `<LIVE>`, `<RELEASE>`, the step 4 output and the backup's location and checksums.
- Read step 15 now: it decides what happens if step 8 goes wrong.

## 6. Build and upload the three versions (no traffic yet)

Building and uploading changes no traffic; it can be done before the migrations to keep the window
short. Each upload needs approval.

1. The release worktree of step 1c, at `<RELEASE>`, preflight accepted.
2. Its dependencies as installed in step 1c (`bun install --frozen-lockfile`).
3. Set `VITE_SUPABASE_URL` and the publishable key to the live Worker's own values (read from the live
   version's bindings; never printed or committed), leave `CLICKAI_DEPLOY_TARGET` unset, and build with
   the release build script. It removes earlier output, builds, and records `<RELEASE>` and the hash
   of every built file. A build made any other way is refused.

```powershell
node scripts/ops/build-release.mjs
```

4. Check the bundle contains the production Supabase URL and no placeholder, and the generated
   `.output/server/wrangler.json` names `klyro` with cron `* * * * *`.
5. Prepare safe mode from that same build, and check both fallbacks:

```powershell
node scripts/ops/build-fallback.mjs
```

```powershell
node scripts/ops/release-preflight.mjs fallback (git rev-parse HEAD)
```

6. Upload in **this order, the release last**, recording each version id with the commit:

```powershell
npx wrangler versions upload --config fallback/stub/wrangler.json --name klyro --message "S0 stub <RELEASE>"
```

```powershell
npx wrangler versions upload --config .output/server/wrangler.safe.json --name klyro --message "S1 safe <RELEASE>"
```

Immediately before the release upload, check the build once more. It also starts the release Worker
(about 15 seconds). It must print `Build accepted`:

```powershell
node scripts/ops/release-preflight.mjs build (git rev-parse HEAD)
```

```powershell
npx wrangler versions upload --name klyro --message "release <RELEASE>"
```

7. Record `<S0>`, `<S1>`, `<NEW>`. Compare the bindings of each with `<LIVE>`: same secret and
   variable names and plain-text value hashes, same compatibility date and Durable Objects (30 bindings
   per notes for `<NEW>`; `<S1>` and `<S0>` lack only the static assets). Any other difference: stop.

### The Worker startup check

`scripts/ops/worker-startup-smoke.mjs`, run by `release-preflight.mjs build` on the release build
and by `fallback` on S1 and S0. A build that typechecks, bundles and passes every test can still be
refused by the runtime (on 2026-11-28 a text constant among the entry's exports did).

**It proves**, for the files in the folder, with the entry, compatibility date, flags and Durable
Object classes of that wrangler file, in `workerd 2026-11-23`:

- the Worker starts: no import, export or syntax error, nothing thrown while loading, and nothing
  the runtime forbids while loading (requests, timers, random values);
- every `.mjs` and `.js` module loads, including those the application imports only on demand;
- the entry has `fetch` and `scheduled` handlers and exports every Durable Object class;
- `GET /auth` answers 200 for the release (503 for S1 and S0), and each Durable Object can be
  reached;
- none of that tried to reach the network.

S1 loads the application but re-exports only its handlers and its own Durable Object classes, so it
can start when the release is refused for what the release's entry exports; it is refused when the
application cannot load.

Each run first checks that the runtime refuses a Worker known to be broken. Nothing leaves the
machine: every request goes to a local stand-in, settings and secrets are placeholders, and the cron
handler is never run.

**It does not prove:**

- that Cloudflare accepts the upload or runs it the same way (its runtime version, size and CPU
  limits, startup time limit, Durable Object migrations, bindings and plan are not checked);
- that the live secrets and variables exist or are right;
- that any other page, API route, server function, webhook, cron job or Durable Object method works,
  or that anything works against the real database or a provider;
- an on-demand import of a file that is not in the build (it only runs when that code runs);
- anything about a version already uploaded: `rollback` reads git only and starts nothing;
- in CI: the runtime is not installed there, so its tests are skipped. The release preflight runs
  them and refuses a skip.

From the first upload until step 8, **change no secret or variable** (including
`OUTBOUND_CALLING_DISABLED`): a secret change builds on the latest uploaded version and may deploy
it before its migrations. Use the database emergency stop in that window.

## 7. Migrations before the deploy

Quiet period. Order: `20261208090000`, `20261209090000`, `20261209100000`. Follow the per-migration
preconditions and ticks in the checklist. Run each command from the release worktree. Each also creates
the temporary login role described in step 4: include that in the approval. After each execute script,
undo its approval line (`git checkout -- docs/gate-outbound-execute-<version>.sql`).

```powershell
npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f docs/gate-outbound-execute-20261208090000.sql
npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f docs/gate-outbound-verify-20261208090000.sql
npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f docs/gate-outbound-execute-20261209090000.sql
npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f docs/gate-outbound-verify-20261209090000.sql
npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f docs/gate-outbound-execute-20261209100000.sql
npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f docs/gate-outbound-verify-20261209100000.sql
```

Do **not** run `20261210090000` yet. From here until step 8 no bridge token can be created. The live
build keeps working (it is refused only calls and number changes for closed or ineligible customers),
so a pause here is safe. The new Worker **dials nothing** without `20261209100000`: do not go to step 8
unless all three verify scripts passed. If the release is abandoned here, see step 15.

## 8. Deploy the Worker

```powershell
npx wrangler versions deploy <NEW>@100% --name klyro --yes
```

## 9. Health checks (first 15 minutes)

- `npx wrangler deployments status --name klyro`: `<NEW>` at 100%.
- `npx wrangler tail --name klyro`: no new errors; the minute tick runs; `sweep.*` succeed;
  `campaign.dispatch` `skipped: disabled` (job results); no `provisioning_sweep:run_failed`.
- https://clickai.in loads and sign-in works.
- `POST https://clickai.in/api/public/operator/mcp` without a token returns 401 (use the host in
  `TELEPHONY_WEBHOOK_BASE_URL` if different).
- Rerun the read-only checks: `protected_fingerprints`, `numbers` and `live_mapping_differences`
  unchanged from step 4.
- Place no test call to a live customer; watch their next real calls (no new `not_admitted`,
  `credential_mismatch` or 5xx on the agent API).
- `outbound_guard` reads `true` and `10`; `identity.latest_migration` is `20261209100000`.
- For each customer in `closed_customer_numbers`: the admin uses **Pause lines again** (approval; it
  changes Sarvam). Whatever is not confirmed stays marked "line unconfirmed": settle it in Sarvam and
  run it again. Until then that line may answer.

## 9b. Check the fallbacks (before anything else is tested)

With the release at 100%, add one fallback at **0%** (it receives no ordinary traffic), request it by
[version override](https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/),
and remove it again. Approval required. Never name `<LIVE>` here.

```powershell
npx wrangler versions deploy <NEW>@100% <S1>@0% --name klyro --yes
```

```powershell
curl.exe -s -D - -o NUL -H 'Cloudflare-Workers-Version-Overrides: klyro=\"<S1>\"' https://clickai.in/auth
```

- Expect `503` with `x-clickai-mode: safe`. **No such header means the override was ignored** and the
  release answered: S1 is not verified.
- The same request as a POST to `/api/public/sarvam/agent/context` (add `-X POST`) must answer without
  that header (the application's own `401`).
- Repeat with `<S0>`: expect `x-clickai-mode: stub` on both.
- Finish with `npx wrangler versions deploy <NEW>@100% --name klyro --yes`.

Cloudflare does not document which version a cron tick reaches during a split; both fallbacks skip it.
Check that the same hostname is the one Sarvam's tools and webhooks call.

Rehearsed 2026-12-02 on a throwaway Worker (since deleted; `klyro` stayed on `de760cc4` at 100%):
a 0% fallback received no cron ticks (cron follows the percentages), Durable Objects stayed on the
100% version during 100/0 splits (also for override requests), and an override works only while its
version is in the deployment: after the final deploy above, an override for `<S1>` or `<S0>` is
ignored and the release answers. Keeping each split between cron ticks is optional extra caution.
Not rehearsed: the `clickai.in` hostname itself (this step checks it).

**Done 2026-12-02 15:40–15:44 UTC on `klyro`: passed.** `<S1>` answered `/auth` and an unauthenticated
`POST /api/public/operator/mcp` with `503` + `x-clickai-mode: safe` (also on `app.clickai.in`) and the
agent context `POST` with the application's `401`; `<S0>` answered all three with `x-clickai-mode: stub`.
Without the header nothing changed; every cron tick, including one during each split, ran on the
release; after the final deploy both overrides were ignored.

## 10. Dashboard, wizard, then the guard

On an approved test account (not a protected or real customer; a new sign-up is a production write
and needs approval):

1. The dashboard and the admin provisioning list load.
2. Complete the setup wizard once. Reload: it does not open again; one business and one receptionist.
3. Open `/app/onboarding` again: the saved values are prefilled; finishing without edits changes
   nothing.

Then apply the guard, only when `<NEW>` has been at 100% for at least 30 minutes and step 9
still holds (browser tabs opened before the deploy still run the old wizard; a reload fixes
them):

```powershell
npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f docs/gate-outbound-execute-20261210090000.sql
npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f docs/gate-outbound-verify-20261210090000.sql
```

Verify: save the test account's wizard or Business page once more without error; the read-only checks
show no new duplicates.

## Provisioning checks (before any supervised call)

- Submitting an incomplete setup is refused and lists what is missing.
- A complete submission on the test tenant creates exactly one job, in a waiting state; submitting
  again joins it.
- No job appears because of a payment (watch for it; make no payment for this check).
- The admin page shows the job and its work order for the right customer ID.

Run no provisioning action on a customer listed in `live_mapping_differences` or on Smile Dental.

### Protected customers

From this release, Smile Dental (organization `5669e43f-33ac-445d-8d70-0886c6aa30de`) is a protected
live customer in code (`src/lib/protected-customers.ts`). "Smile Dental 1" and every other customer
are not affected. ClickAI may make a protected customer quieter, never change it:

- **Refused**, before anything is read, written or sent to Sarvam, with "… is a protected live
  customer": provisioning (any trigger, including the customer's own activation and the sweep),
  operator bridge tokens (new ones are not issued, older ones are revoked on first use), registering
  or mapping either agent, confirming outbound calling or outbound tool credentials, releasing an agent
  ID, issuing or rotating its integration credential, creating, adopting, syncing, moving or resuming a
  deployment, webhook rotation and the resume after it, re-verifying the live deployment, clearing an
  admission block, confirming or assigning a number, registering a connection, activating,
  re-enabling, un-holding, releasing or moving its number (or moving a number to it), changing its
  test callers, launching a campaign, single outbound calls through Sarvam, AI outbound calls through
  LiveKit and Vobiz (an outsider still sees "not found"), and publishing or rolling back an agent
  version (the customer's own included: each one updates the live Sarvam deployment).
- **Still works**: pause a deployment, admin pause (hold), inbound or outbound off, suspend, withdraw
  outbound, disable the credential, close the customer, stop campaigns, the emergency stop, and the
  customer's own inbound calls, bookings, business details and dashboard. Saving agent settings
  still works; publishing them does not.
- **Not prevented**: changes made in the Sarvam or Vobiz consoles, by SQL in the database, or by the
  Worker version live before this release. A new code path is protected only if it calls the same
  guard: review any new change to a line, agent, number or call for it.

Proof: `src/lib/protected-customers.test.ts` (37 tests, a release safety test pinned by the
preflight): each refusal happens before any database write, Sarvam or LiveKit request, call
reservation or dispatch, and removing any of the 37 guard sites fails it.

A refusal here is expected: do not look for another way round it. Lifting or changing the protection
is a code change to that file, approved by the owner, reviewed, and released like any other (the
preflight refuses an unreviewed change). So restoring Smile Dental's line after a containment needs
that release first; plan containment accordingly.

## 11. Inbound supervised test (approval required)

Tenant "Smile Dental 1" only if the owner approves changing it for this test; otherwise another test
tenant. Never a number ending 0061 or 0870.

1. Finish prerequisites: voice settings, a spare number, connection row, number confirmation.
2. Submit; generate the inbound credential; create a bridge token for this job; check the customer ID.
3. Build the agent from the work order; read the agent ID back before reporting it.
4. Select the credential in Sarvam, commit, submit. Expect: deployment created paused, verified,
   resumed, number active.
5. One call from your own phone: greeting, business facts, availability, a booking, call outcome.
   The booking is in this tenant only; the call is recorded as inbound.
6. On the same number: **Pause** (Sarvam shows paused, a call is not answered, **Retry provisioning**
   changes nothing), then **Resume**. Switch inbound **off** (not answered), then **on** (answered).
7. Suspend the number (not answered); assigning it to another customer is refused; **Activate** it
   again.

## 12. Outbound supervised test (approval required)

1. Outbound credential; outbound agent from its work order; report, select credential, commit,
   submit. In Sarvam: 300 seconds maximum, no transfer, only the listed tools.
2. Console voice test (booking is refused there; expected).
3. The allowlist limits calls **only while `OUTBOUND_PILOT_RESTRICTION` is not `off`**, and it was set
   to `off` on 2026-11-24: any eligible contact can be dialled. Restore the restriction and set
   `SARVAM_OUTBOUND_TEST_ALLOWLIST` to your number (changes for every customer, separate approval), or
   have the owner accept testing without it. No campaign may be running. Enable outbound on the test
   number, check wallet balance, 09:00–21:00 IST.
4. Confirm the outbound agent, then one call. Expect the outbound agent, booking only for your
   number, opt-out honoured, correct charge. "Transfer me" and "call me back" are refused; one call
   runs past 5 minutes.
5. On failure: "Withdraw outbound".
6. Closure on the test tenant (separate approval): suspend the customer; inbound stops, a single call is
   refused, no number can be assigned to it. Reopen, resume the line, check it answers.

## 12b. Two-number campaign test (separate approval, only after steps 11 and 12 pass)

Only on the release Worker: an earlier build lacks the admin pause, call opt-out and final dial
checks. It places real calls. In this order, stopping at the first thing that is not so:

1. Read only: no campaign anywhere is `running`, `scheduled` or `queued`; no Sarvam campaign is
   active.
2. The test campaign: ClickAI dialling (not Sarvam-paced), exactly the two contacts, **1 attempt**,
   instructions reviewed, caller number and confirmed outbound agent set, a budget of at least two
   worst-case calls, wallet covers it. A finished campaign cannot be run again: make a copy first if
   you want to repeat it.
3. Neither number is an opted-out contact or a do-not-contact lead, neither has an unfinished call,
   and none of the customer's numbers is on an admin pause. The checklist on the campaign page does
   **not** show do-not-contact leads: check the leads screen.
4. Change for **every customer**, while the dispatch switch is still off: remove the value `off` from
   `OUTBOUND_PILOT_RESTRICTION` and set `SARVAM_OUTBOUND_TEST_ALLOWLIST` to the two numbers only, each
   as `+91` and ten digits (any other form is ignored and allows nothing). No other number can then
   be dialled by anyone, single calls included. There is no per-customer switch for campaign calling.
5. 09:00–21:00 India time, Sarvam credits available. Switch `CAMPAIGN_DISPATCH_ENABLED` to `true`
   (Appendix A1), then launch only the test campaign.
6. Watch both calls to their outcome. A person who says not to be called again is added to
   do-not-call and stays there until an owner or admin reverses it.
7. Switch `CAMPAIGN_DISPATCH_ENABLED` back to `false`; confirm `skipped: disabled`. Restore the pilot
   settings only with the owner's approval.

To stop during the test: pause the campaign, or the database emergency stop. A call already sent
cannot be ended.

## 13. Vobiz routing verification

Read only in the consoles. Before activation: the spare number is on the Sarvam connection and in no
other deployment. After: the deployment lists exactly that number and the new agent; ClickAI's
verification is all green; Smile Dental's deployment, agent, version and number are unchanged.

## 14. Monitoring (48 hours)

- Logs: `provisioning_sweep:run_failed`, `provisioning_runs:event_write_failed`,
  `provisioning_runs:fail_write_failed`, `operator_bridge:*`, `sarvam_agent:credential_mismatch`,
  `campaign_dispatch:agent_not_outbound_ready`, agent-API 401/403 rates.
- Safety: numbers marked "line unconfirmed" (admin numbers page); audit `CUSTOMER_PAUSE_INCOMPLETE`,
  `NUMBER_SUSPEND_INCOMPLETE`, `NUMBER_REACTIVATE_INCOMPLETE`; outbound calls closed as never started
  without an emergency stop or closure to explain them.
- Wizard: errors from `save_business_setup`; `BUSINESS_SETUP_EXISTS` (an old tab: ask to reload).
- Daily, with the read-only checks: open jobs and their age, live mapping differences, duplicate
  records, protected fingerprints (a real change by that customer also changes them: explain it).

## 15. Rollback and containment

### Which Worker versions may be deployed (after step 8)

Only a version **built from `<RELEASE>` or a later commit that contains it**, accepted by:

```powershell
node scripts/ops/release-preflight.mjs rollback <target-commit> <RELEASE>
```

and whose recorded settings keep campaign dispatch off. For a rollback target the script checks the
commit's files (manifest, SQL, safeguards, fallbacks) without running them. It reads git only: matching the version
to its commit uses the upload message and your record, and it cannot read switch values (a version
carries the secrets and variables of its time).

### The two fallbacks

|                   | **S1 safe mode** `<S1>`                                                                                                                                                                                       | **S0 stub** `<S0>`                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Source            | the release build behind `fallback/safe-mode/`                                                                                                                                                                | `fallback/stub/`, no application code              |
| Answers           | Sarvam agent context, five agent tools, Sarvam call webhooks, platform Razorpay webhook                                                                                                                       | nothing (503)                                      |
| Refuses           | every page, admin and customer action, provisioning, activation, cron routes, campaigns, outbound claims, operator bridge, Vobiz, WhatsApp, Instagram, customer payment webhook, the old client-context route | everything                                         |
| Background jobs   | none                                                                                                                                                                                                          | none                                               |
| Outbound requests | this database and Google Calendar only                                                                                                                                                                        | none                                               |
| Use when          | an admin, customer, provisioning, activation, campaign or dialling fault                                                                                                                                      | S1 is also broken, or its own routes are the fault |

Tools approved in S1: `get_business_info`, `check_availability`, `book_appointment`, `request_callback`,
`record_call_outcome`. Allow nothing more during an incident.

**Neither stops:** inbound lines being answered by Sarvam, campaigns Sarvam runs itself, calls already
in progress, or writes a signed-in browser makes straight to the database. Jobs queued meanwhile (S1
can queue them) run when a full version returns. S1 shares the release's code: a fault in what it
still answers is a fault in S1.

If the release's protections are only refusing too much, do not switch: they fail closed. Fix forward.

### Prohibited after step 8

- `8d829f5b` (the live build before this release), `93d8e40b`, `1ae64e26`, `109bb657` and **every older
  version**, including `009eea99`, which also switches campaign dispatch on. `93d8e40b` and older also
  carry the deleted B7 secret. They dial without authorization, ignore admin holds, move
  suspended numbers and let jobs resume paused lines.
- Any build of `main`, `f283458`, `87e2ece` or any commit that does not contain `<RELEASE>`.
- **Retry build**, a manual Cloudflare build, a deploy hook, or re-enabling automatic builds while
  `main` lacks `<RELEASE>` (this includes a Lovable publish).
- `wrangler rollback`, `wrangler deploy`, `nitro deploy`.
- **`wrangler secret put` or any variable change while a fallback is deployed:** it builds on the latest
  upload, which is the release, and would put it back.
- Setting `CAMPAIGN_DISPATCH_ENABLED` to `true` as part of any recovery.
- Rolling back `20261209100000`, `20261209090000` or `20261208090000`, or anything at or before
  `20261207090000` (Razorpay, applied 2026-12-01).
- Rollback or deploy commands from any other document.

### Triggers

Live inbound calls lose business data or show new agent-API errors; any outbound call with an
unexpected agent; any number activated or resumed that nobody asked for; unexplained change of a
protected fingerprint; sweep errors repeating for 10 minutes; sign-in, dashboard or wizard failing.

### Emergency procedure

One person runs it; everyone else stops using admin actions.

1. **Stop new outbound calls** (database, no deploy; `outbound-emergency-stop-runbook.md`, layer 1).
2. **Deploy a fallback** (stops campaigns, provisioning, activation and every other action):

```powershell
npx wrangler versions deploy <S1>@100% --name klyro --yes
```

If the fault is in call tools or webhooks, or S1 misbehaves:

```powershell
npx wrangler versions deploy <S0>@100% --name klyro --yes
```

3. **Check it took:** the `curl.exe` request of step 9b without the override header shows
   `x-clickai-mode: safe` (or `stub`). In `npx wrangler tail --name klyro`, S1 logs
   `safe_mode:scheduled_skipped` each minute and no `jobs:tick`.
4. **In the Sarvam console:** pause any campaign Sarvam runs itself, and any line that answers wrongly
   (under S0, every line whose agent needs ClickAI's tools).
5. **If neither fallback can be deployed:** disable background jobs
   (`node scripts/ops/klyro-cron.mjs disable --yes`; it stops **all** queued work). If ClickAI may
   still be changing Sarvam, revoke its Sarvam API key in the Sarvam console (this also stops ClickAI
   pausing lines; not yet verified, see the readiness checklist).
6. **Verify:** the emergency-stop status shows no outbound call admitted since the stop; provisioning
   jobs are unchanged (read-only checks); Sarvam shows the expected deployments.

### Other containment, with the release still deployed

- **Bridge tokens:** revoke them in the admin panel (both fallbacks refuse the bridge anyway).
- **One line:** **Pause** it in ClickAI.
- **Wizard only:** roll back the guard `20261210090000` (approval line
  `ROLL BACK 20261210090000`, `docs/gate-outbound-rollback-20261210090000.sql`). It is the only
  database rollback permitted with the release Worker live.

### Leaving a fallback: fix forward

1. Commit the fix on the release branch, push, wait for both CI runs, run the preflight in `release`
   mode. If the fix needs a migration, it needs its own gate script, rehearsal and approval, and the
   preflight's migration list changes with it.
2. Step 6 again (new S0, S1 and release; release last), then check at 0% beside the version now
   serving, then 100%. Returning to `<NEW>` unchanged is permitted only if the incident proves to be a
   false alarm.
3. Re-enable cron if disabled. For every line paused in the Sarvam console, press **Pause** in ClickAI
   so that the hold is recorded. Review each campaign. Smile Dental's hold cannot be removed while it
   is protected: that needs the release that lifts the protection ("Protected customers").
4. Remove the emergency stop **last** (it lets running campaigns dial if dispatch is on). A new Sarvam
   key, if one was revoked, only once the fixed release is the latest upload.

### If the release is abandoned before step 8

`<LIVE>` is still serving, so nothing is rolled back in Cloudflare, and the prohibitions above do not
yet apply to it. Prefer to **leave the applied migrations in place**: the live build works with them
(it cannot create bridge tokens, the safe state) and `<NEW>`, still the latest upload, would not be left
without its schema if a secret change deployed it. Only if the schema itself is the problem, newest
first, with approval line `ROLL BACK <version>`, each refusing unless its version is the latest:

1. `docs/gate-outbound-rollback-20261209100000.sql` (removes the database's closed-customer refusals)
2. `docs/gate-outbound-rollback-20261209090000.sql`
3. `docs/gate-outbound-rollback-20261208090000.sql` (revokes live tokens, then drops the scope; blocks
   **every read of `organizations`** until it commits: sign-in and dashboards stall, quiet period only)

After any of these, change no secret or variable until a version that does not need the removed objects
is the latest upload. The scripts cannot see which Worker is live: check
`deployments status` first.

### Recovery from a failed script

- Execute script failed or timed out: nothing changed. Read the `GATE_...` message; a lock timeout or
  "existing data changed" during traffic may be retried in a quieter moment; anything else stops the
  release. `NOT_APPROVED` means the approval line is not the exact phrase in the script's header
  (`20261210090000` needs `APPLY 20261210090000 AFTER THE NEW WORKER SERVES ALL TRAFFIC`).
- Rollback scripts (`ROLL BACK <version>`, newest first) were rehearsed on a restored copy of production
  on 2026-12-02: data unchanged, schema back to production's, history back to `20261207090000`.
- Result unknown (connection lost): run the read-only checks; `latest_migration` says whether it
  committed. Never rerun blindly (the script refuses a second run anyway).
- Not undone by anything above: rows saved by the new wizard, provisioning jobs, agents registered and
  Sarvam deployments created or paused in the window. Review them by hand; delete nothing automatically.
- Restoring the database backup is the last resort and is not rehearsed against production
  (`production-backup-and-restore-rehearsal.md`, last section).

## Rehearsal status

Rehearsed on disposable PostgreSQL only: the four applies, verifies, refusals and rollbacks, with the
old and new writes at each stage (`release_sequence.pg.test.ts`). The preflight script is tested with
simulated git answers. S1 and S0 are tested in `scripts/ops/fallback.test.mjs` and were run on
2026-11-28 in the local Workers runtime with simulated services (refusals, cron, Durable Objects,
outbound blocking; no successful call or booking against a database). On 2026-12-02 the backup
(practice dump of production) and its local restore passed, and the four gates were applied, verified,
rolled back and applied again on that copy of production, about 1 s each including Docker start-up
(`production-backup-and-restore-rehearsal.md`, results). **Not** rehearsed: anything against production
other than the read-only dump, Cloudflare or Sarvam, version overrides, switching versions, lock
durations under live traffic, restoring over production, or a fix-forward release.

Local validation of the uncommitted release worktree, 2026-11-30 (not CI; details in
`pre-deployment-readiness-checklist.md`, "Release safety work M1 to M5"): every PostgreSQL suite in a
disposable Docker container without network (PostgreSQL 18.7, Node 22; only the real-PostgREST checks
skipped, as in CI), including the release rehearsal of the four migrations; the voice agent's 29 spec
files and `voice-agent-api.test.ts`; the release build, S1 and S0 started in the pinned runtime; the
preflight's static checks (only the release manifest missing, which is written at step 1a). CI on the
release commit is still required (step 1c).

## Appendix A: Cloudflare findings of 2026-11-27 (owner actions, not done)

Do these before step 6: a secret change creates a new version from the latest uploaded one and
deploys it, so it must not run while an undeployed upload exists. The code stays the same. Record the
new version ID each time and use the last one as `<LIVE>`.

### A1. Campaign switches

`OUTBOUND_PILOT_RESTRICTION` (2026-11-24 15:19 UTC) and `CAMPAIGN_DISPATCH_ENABLED` (15:20 UTC) were
set on request to `off` and `true`, as `outbound-production-readiness.md` describes. Production ran a
dispatch tick on 2026-11-25. No later secret change appears in the version history.

- Only `true` (any case, spaces ignored) turns dispatch on. Absent or anything else is off.
- Only `off` removes the call list. Absent or anything else keeps it, failing closed.
- The switch changes no campaign: one left `running` waits and **resumes by itself** when the switch
  returns to `true` (tested). Pause a campaign in the app if it must not resume.
- It does not stop single calls, or a campaign that Sarvam paces (`with_provider_campaign`). The
  emergency stop blocks new ClickAI calls but cannot end what Sarvam has accepted.

**Done 2026-11-27 12:31 UTC, on the owner's approval:** `CAMPAIGN_DISPATCH_ENABLED` set to `false`
(version `109bb657-a7f9-408e-873a-2339771a38b9`: same script, binding names, plain values and compatibility date
as `009eea99`). Before it, no campaign was draft, scheduled, running or paused. After it, the dispatch
jobs reported `skipped: disabled`. Campaign launch and resume are refused meanwhile.

- To switch on again (separate approval): set the value to `true` in the dashboard (Variables and
  Secrets) and deploy.
- Pilot restriction: unchanged (`off`). Anything but `off` also limits every customer's single calls to
  the allowlist.

Emergency stop for all outbound calls: `outbound-emergency-stop-runbook.md`.

### A2. Hex-named binding

Evidence (Cloudflare version history, read 2026-11-27): on 2026-09-16 one Wrangler login ran a series
of secret commands: **09:03:04 this binding** (version 85), 09:04:04 `EXOTEL_API_KEY`, 09:04:43
`EXOTEL_SID`, 09:05:15 an existing secret rewritten, 09:05:32 `EXOTEL_TOKEN`, 09:06:52
`EXOTEL_WEBHOOK_SECRET`. The login is the one that deploys today. The likeliest reading is an Exotel
credential typed where the name belonged. It cannot be proven here: the value cannot be read, and no
code, git commit or local setting contains the string. ClickAI has held no Exotel secret since
2026-11-18.

1. In the Exotel console, compare the account's API key and API token with the binding name (seen in
   the Cloudflare dashboard). Paste it nowhere else.
2. Revoke or regenerate every Exotel API credential. Nothing in ClickAI uses one, so nothing breaks;
   check first that no other system of yours does.
3. If it matches none of them, keep looking (the audit log for that day needs dashboard access) and do
   not rotate unrelated credentials.
4. Delete the binding in the dashboard (Settings → Variables and Secrets), not by command, which would
   put the name in shell history. Verify with the filtered list in step 3: one binding fewer.
5. Never roll back to a version older than that deletion.
6. Afterwards, delete local copies if wanted: `~/.wrangler/logs`, saved session transcripts and
   scratch files and browser screenshots, the one PowerShell history line. Old Cloudflare versions keep the name, so revoking
   is the real fix.
7. Record the outcome in `docs/architecture/saas-scale-plan.md` section 5.

**Outcome, 2026-12-02 (owner-approved):** step 1 found no API key in the Exotel console (2026-11-30), so
steps 2–3 had nothing to act on. The name appears in no code, document or git history of any branch;
nothing reads it. Step 4: deleted in the dashboard (Production → Variables and Secrets → the hex-named
row → Delete → "Delete & Deploy"; its confirmation named only that secret). Cloudflare deployed the
result at once: `8d829f5b-209e-48cc-822c-76640cf52660`, 100% of traffic from 10:10:01 UTC, source
"dash", message "Deleted Secret binding …". Verified read only afterwards: 31 → 30 bindings, the only
one removed the hex-named `secret_text`, none added, no hex-named binding left; script etag and
handlers, plain-text values and runtime (compatibility `2026-09-16`, flags) identical to `93d8e40b`;
cron `* * * * *`; `app.clickai.in` and `clickai.in` HTTP 200; a live tail saw 2 requests and 1 cron run,
all `ok`, 0 exceptions, 0 error logs, all on `8d829f5b`. Step 5 is now the rule in step 3 and step 15.
