# DRAFT — Production release checklist: handoff transfer (ee19094 + rollback-gate fix)

Status: **DRAFT, prepared 2026-12-04. Nothing in this checklist has run.** It does not replace
`docs/production-deployment-runbook.md` (dated 12-02, not modified). Committed with the rollback-gate fix
(2026-12-05), so it is part of the release commit's reviewed tree.

| Item | Value |
|---|---|
| Release commit `<RELEASE>` | The rollback-gate fix commit: the only child of `ee19094e40c6dcdde40c147523718e52e8ac10f8` (merge of PR #9, CI 47389458120 green) on branch `release/handoff-rollback-gate-fix`. Resolve it with `git rev-parse release/handoff-rollback-gate-fix`; after the approved push it is also origin `feature/provisioning-phase4-master-agent`. Execute and verify gates are byte-identical to ee19094; only the rollback gate (and its generator, release-sql.json, a test, this checklist and the manifest) changed |
| CI | ee19094: GitHub Actions "Test" run 47389458120, green. `<RELEASE>`: runs only after the push (needs its own green run before Stage 1) |
| Migration | `supabase/migrations/20261216090000_handoff_transfer_destination.sql` (sha256 `c5a88241…7f27`, recorded md5 `97d1445004ca764c6c42563c56a6e2bb`) |
| Prod DB | project `eorazvlmqwunmhwviocn`, system id `7678069749886157684`, latest applied `20261215090000` (history count 95) |
| Live Worker | `klyro` version `66614312-1ac3-4d8e-bf1b-05805603b585` (commit 9263407) |
| Worker rollback target | `66614312-1ac3-4d8e-bf1b-05805603b585` (commit 9263407, current live; Owner decision 12-04). Not `20fc5a75` (predates `save_enquiry`) |
| Wrangler | always `npx -y wrangler@4.168.0` (below: `$W`) |
| Never deploy | `c76c535d` (undefined Supabase key), or anything before `8d829f5b`, `93d8e40b`, `1ae64e26`, `109bb657`, `009eea99` |

Roles: **Owner** = Dhanush (approvals, passwords, dashboard sign-ins, Sarvam console). **Operator** = Claude,
acting only after the stage's approval phrase is typed in chat. Approvals are per stage and do not carry over.

Global rules (every stage):
- Cloudflare automatic builds stay **disabled** (Workers & Pages → klyro → Settings → Builds: no connected
  build / auto-deploy off). Never retry or start a Cloudflare build, never use a deploy hook, never
  `wrangler deploy`, never `wrangler rollback`. Pushing to `main` auto-deploys if builds are on — `main` is not
  touched by this release.
- Never print secret values. Variable **names** only. `versions view` output is never printed unfiltered.
- Never `supabase db query --linked` (it mints a write login role, even for reads). DB access is psql in
  Docker `postgres:18` through the pooler, password typed by the Owner.
- No Sarvam changes, no test calls, no outbound/campaigns, no Smile Dental / +9179658***61 in this release.
- Never force-push or rewrite pushed history (Lovable).

---

## Stage 0 — Pre-deployment checks and environment (read-only)

Responsible: Operator (local), Owner (dashboard sign-ins). Approval phrase to start: none (read-only).

| # | Command | Expected | Stop if |
|---|---|---|---|
| 0.1 | `git ls-remote origin refs/heads/feature/provisioning-phase4-master-agent refs/heads/main` | release branch `<RELEASE>` (after the approved push), main `67d6614685fa…` | either differs |
| 0.2 | `git worktree add ..\release-handoff <RELEASE>` (new, detached, clean) then in it `git status --porcelain` | empty | any output |
| 0.3 | `$W whoami` | the ClickAI Cloudflare account | wrong account / not signed in |
| 0.4 | `$W deployments status --name klyro` | exactly one version, `66614312-…` at 100% | anything else at 100%, or a split |
| 0.5 | Cloudflare dashboard → klyro → Settings → Builds (Owner looks) | no Git build connected, or automatic builds off | builds on → stop until Owner turns them off |
| 0.6 | `$W secret list --name klyro \| ForEach-Object { $_ -replace '[0-9a-fA-F]{32,}', '<hidden>' }` | names include `SUPABASE_SERVICE_ROLE_KEY`, `SARVAM_ORG_ID`, `SARVAM_WORKSPACE_ID`, and `SARVAM_OUTBOUND_VOICE_API_KEY` or `SARVAM_VOICE_AGENTS_API_KEY` (also listed as plain vars is fine) | `SUPABASE_SERVICE_ROLE_KEY` missing; no Sarvam key/org/workspace → transfer-result job and verification cannot read Sarvam (release can still go, but stop and ask) |
| 0.7 | Bindings of live version, names/types only (Operator script, values hashed, never printed) | 34 bindings incl. plain `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_URL`/equivalent, `ASSETS` | count ≠ 34 or a name missing |
| 0.8 | `docker version` and `docker image inspect postgres:18` | daemon up, image present | Docker down |
| 0.9 | `node --version`, `bun --version` (as CI) | same majors as CI | mismatch |

Environment variables:
- **Build-time (shell only, for `build-release.mjs`)**: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`.
  Take the key **from the live version's plain `SUPABASE_PUBLISHABLE_KEY` binding**, never from `versions view`
  JSON (the c76c535d "undefined" incident). `buildEnvProblems` refuses empty or `"undefined"`.
- `CLICKAI_DEPLOY_TARGET` must be **unset** in the build shell.
- **Worker runtime (already on klyro, `keep_vars: true`)**: `SUPABASE_SERVICE_ROLE_KEY` (required by `wrangler.json`),
  `SUPABASE_PUBLISHABLE_KEY`, `SARVAM_ORG_ID`, `SARVAM_WORKSPACE_ID`, `SARVAM_OUTBOUND_VOICE_API_KEY` or
  `SARVAM_VOICE_AGENTS_API_KEY`. **This release adds no new variable names.** No secret is changed.

Stop conditions (Stage 0): any row's "Stop if"; local branch/commit not `<RELEASE>`; any uncommitted file in the
release checkout; live version not 66614312.

---

## Stage 1 — Release preflight and clean build (local only, nothing uploaded)

Responsible: Operator. Approval phrase: `START PREFLIGHT <RELEASE>`.

In the clean release checkout (`..\release-handoff`):

| # | Command | Expected | Stop if |
|---|---|---|---|
| 1.1 | `bun install --frozen-lockfile` | no lockfile change; `git status --porcelain` empty | lockfile changes |
| 1.2 | `node scripts/ops/release-preflight.mjs release <RELEASE>` | accepted: branch tip = `<RELEASE>`, contains `main`, `b60b77f`, `f283458`, `87e2ece`; gate files regenerate identically; safety tests and fallbacks pass | any refusal |
| 1.3 | `node scripts/ops/release-preflight.mjs fallback <RELEASE>` | S0 stub and S1 safe configs prepared | refusal |
| 1.4 | In the same shell: set `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` (live values, step 0.7), `Remove-Item Env:CLICKAI_DEPLOY_TARGET -ErrorAction SilentlyContinue`; then `node scripts/ops/build-release.mjs` | build passes; `.output/build-info.json` records `<RELEASE>` and a clean tree | build error; dirty tree |
| 1.5 | Bundle check: count client bundles containing the key (compare by sha256, print counts only) and bundles containing the string `undefined` where the key should be | key in ≥1 bundle (12-04 build: 4); 0 "undefined" | 0 bundles carry the key |
| 1.6 | `node scripts/ops/release-preflight.mjs build <RELEASE>` | accepted ("it starts") | refusal |

Stop conditions (Stage 1): any refusal; manifest drift; any key mismatch or `undefined` key in the bundle; the
build was not from a clean tree at `<RELEASE>`.

---

## Stage 2 — Migration 20261216090000: approval gate, execution, verification

Responsible: Owner (types the DB password and the phrase), Operator (runs the runner).
**Must complete before the new Worker serves traffic.** The live Worker 66614312 ignores the new columns
(all additive; `transfer_attempts` has a constant default, no table rewrite).

Tooling (prepared 2026-12-04, not run): `C:\Users\chdha\clickai-backups\a-20261216090000\` (see its README.md).
`run.ps1`, `export.ps1` and `rollback.ps1` take every gate from the release commit itself (`$expectedCommit`/`$rollbackCommit` in lib.ps1) and require its pinned SHA-256.
Local SQL (`check.sql`, `export-*.sql`) is pinned in `SHA256SUMS-tooling.txt`. Owner types the DB password at a hidden prompt.

| # | Command | Expected | Stop if |
|---|---|---|---|
| 2.1 | `powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\chdha\clickai-backups\a-20261216090000\run.ps1 -DryRun` | step 0 passes: commit present, every pin matches, gate embeds the pinned migration; nothing connected | any `STOPPED` |
| 2.2 | Owner types `APPROVE EXPORT 20261216090000`, then `...\a-20261216090000\export.ps1 -Mode pre` (read only) | `exports\pre-<ts>Z\` with `leads-agent_configs.dump` (pg_restore lists both tables), `agent_configs-transfer.csv` (row count = snapshot count), `COMPLETE.json`, `SHA256SUMS.txt` | any `STOPPED`; pg_dump RLS error |
| 2.3 | Runner step 1 (read-only `check.sql`, inside 2.5) | system id `7678069749886157684`; latest `20261215090000`; history 95; 0 new columns; 0 leads outside the new outcome list; service_role grants present; 0 long transactions / locks; `safe_to_apply: true` | any differs (runner stops before any change) |
| 2.4 | **Approval gate.** Owner types in chat: `APPROVE MIGRATION 20261216090000`. The runner sets the SQL approval value in a **copy** of the execute gate only: `APPLY 20261216090000 BEFORE THE NEW WORKER SERVES TRAFFIC` | — | phrase not typed exactly |
| 2.5 | `powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\chdha\clickai-backups\a-20261216090000\run.ps1` (runs `--single-transaction`, `lock_timeout 5s`, `statement_timeout 60s`) | JSON `applied: "20261216090000"`, `existing_data_unchanged`, `objects_present: true`, latest `20261216090000` | any `GATE_20261216090000_*` exception (whole transaction rolls back; do not retry without diagnosis) |
| 2.6 | Runner step 3: verify gate `docs/gate-outbound-verify-20261216090000.sql` (read-only txn) | `all_pass: true`; history count 96; md5 `97d1445004ca764c6c42563c56a6e2bb` | `all_pass` false |
| 2.7 | Runner step 4: post-check | history 96, md5 matches, 7 new columns empty, service_role can update them; protected fingerprints, ACL/RLS/policies/triggers/grants unchanged; `authenticated` still has no INSERT/UPDATE on `agent_configs`; existing leads have `transfer_attempts = 0`; SHA256SUMS written | any change |

Objects expected after 2.5: `agent_configs.transfer_verified_number`, `transfer_verified_at`,
`transfer_verification_interaction_id`; `leads.transfer_end_reason`, `transfer_leg_status`, `transfer_checked_at`,
`transfer_attempts`; constraints `agent_configs_transfer_verified_check`, `leads_transfer_outcome_check`
(includes `not_transferred`), `leads_transfer_evidence_check` (includes `transfer_attempts`); index
`idx_leads_transfer_pending`.

Stop conditions (Stage 2): pre-check differs; export missing; gate exception; `all_pass` false; post-check
differs. On stop after a successful apply: leave the migration in place (live Worker ignores it) and go to
R-M only on the Owner's explicit rollback phrase.

---

## Stage 3 — Worker upload (inert) and deployment at 100%

Responsible: Operator. Approval phrases: `APPROVE UPLOAD <RELEASE>` (3.1–3.5), then `APPROVE DEPLOY <RELEASE> 100%` (3.6–3.9).
Prerequisite: Stage 2 `all_pass`.

| # | Command | Expected | Stop if |
|---|---|---|---|
| 3.1 | `$W versions upload --config fallback/stub/wrangler.json --name klyro --message "S0 stub <RELEASE>"` | new version id (S0) | upload error |
| 3.2 | `$W versions upload --config .output/server/wrangler.safe.json --name klyro --message "S1 safe <RELEASE>"` | new version id (S1) | upload error |
| 3.3 | `node scripts/ops/release-preflight.mjs build <RELEASE>` (again, immediately before) | accepted | refusal |
| 3.4 | `$W versions upload --name klyro --message "release <RELEASE> (handoff transfer)"` | new version id (NEW); live still 66614312 at 100% | upload error; anything deployed |
| 3.5 | Compare NEW vs 66614312 bindings (names, types, plain-value hashes) and compat date `2026-09-16` + `nodejs_compat`; fetch the app bundle with header `Cloudflare-Workers-Version-Overrides: klyro="<NEW>"` and compare key hash to `SUPABASE_PUBLISHABLE_KEY` | 34 bindings identical; key hash equal | any binding differs; key differs/undefined |
| 3.6 | Wait for a cron tick to pass (cron `* * * * *`), then `$W versions deploy <NEW>@100% --name klyro --yes` | deploy accepted | error |
| 3.7 | `$W deployments status --name klyro` | NEW alone at 100% | split or other version |
| 3.8 | 9b fallback check: `$W versions deploy <NEW>@100% <S1>@0% --name klyro --yes`, probe with override header to S1 (expect `/auth` 200 safe page, `save_enquiry` 503 safe); then same with S0 (all 503 stub); then `$W versions deploy <NEW>@100% --name klyro --yes` | each fallback answers as expected; NEW alone at the end; overrides ignored | a fallback serves app code or errors unexpectedly |
| 3.9 | Record NEW, S0, S1 ids in the release log | — | — |

Stop conditions (Stage 3): any upload/compare failure **before** 3.6 → stop, nothing to undo (uploads are inert).
Any failure **from** 3.6 → go to R-W immediately.

---

## Stage 4 — Post-deployment health and verification (read-only)

Responsible: Operator (probes, tail), Owner (signed-in admin check). Window: 10 minutes after 3.8.

| # | Check | Expected | Stop if (→ R-W) |
|---|---|---|---|
| 4.1 | `$W tail --name klyro --format json > tail.jsonl` in background, summarise with `node C:\Users\chdha\clickai-backups\deploy-9263407\tailsum.js <since>` (copy to the new release folder) | cron ticks every minute on NEW, 0 exceptions, 0 error logs | any exception or error log tied to NEW |
| 4.2 | `curl -s -o NUL -w "%{http_code}" https://app.clickai.in/` and the marketing site | 200 | non-200 |
| 4.3 | Supabase `GET <SUPABASE_URL>/auth/v1/settings` with the publishable key | 200 | non-200 |
| 4.4 | Served key hash (no override) | equals `SUPABASE_PUBLISHABLE_KEY` hash | differs |
| 4.5 | `curl -s -X POST -o NUL -w "%{http_code}" https://app.clickai.in/api/public/sarvam/agent/tools/save_enquiry` (no auth) | 401 | 404/500 |
| 4.6 | Same for `request_callback`, `agent/context` (POST, never GET) | 401 | other |
| 4.7 | Anonymous REST read of `leads`, `organizations`, `agent_configs` | denied / empty | data returned |
| 4.8 | Owner: admin signed in → agent page loads the "Human handoff" card (read-only look, no save) | card loads, switch off, no number | card errors (means migration/Worker mismatch) |
| 4.9 | After ≥5 min: `sweep.handoff_transfer_reconcile` runs in the tail / job log | succeeded, 0 rows due | job errors |
| 4.10 | VAA-000005 live inbound unaffected (no call placed): Sarvam deployment still on v3; recent `sarvam_agent_events` show no new errors | unchanged | errors |

Stop conditions (Stage 4): any "Stop if" → R-W, then report. Do not attempt a fix-forward in production.

---

## Rollback

### R-W — Worker rollback (code only; migration stays — it is additive and harmless to older code)
Responsible: Operator, on Owner phrase `ROLL BACK WORKER` (or immediately, without waiting, on a Stage 3/4 stop
condition that affects live traffic — then report).

    $W versions deploy 66614312-1ac3-4d8e-bf1b-05805603b585@100% --name klyro --yes
    $W deployments status --name klyro

- Target: `66614312-1ac3-4d8e-bf1b-05805603b585` (9263407, the version live before this release; Owner decision
  12-04). It works with the migrated DB (it ignores the new columns) and keeps `save_enquiry`, which VAA-000005
  v3 calls.
- **Not** `20fc5a75` (1f07d64): it predates `save_enquiry` (404), so VAA-000005 enquiry saves would fail.
- Recovery if 66614312 misbehaves: S1 (safe), then S0 (stub) from Stage 3.
- Never `c76c535d`; never `wrangler rollback`; never a Cloudflare build.
- Expected after: 66614312 alone at 100%; repeat 4.1–4.7 (save_enquiry POST without auth → 401). The 4.8 card and
  4.9 sweep do not exist on 66614312.

### R-M — Migration rollback (only after R-W, only on Owner phrase)
Responsible: Owner (password, phrase), Operator.

**Rollback gate fixed in `<RELEASE>` (2026-12-05; owner decision: release the fix commit):** at ee19094 the
rollback gate refused whenever a lead held `initiated` or `not_transferred`. The rollback file's mapping to
`attempted`, and the `updated_at` stamp `trg_leads_updated` gives those rows, failed its data check. The corrected
gate accepts exactly those two changes. It refuses any other data change, any schema change around the
migration, edited history, and missing migration objects.

Rehearsed in `supabase/migrations/handoff_transfer_rollback_gate.pg.test.ts` (12 tests) on PostgreSQL 17 and 18,
plus an end-to-end run of the a-20261216090000 tooling on both.

`rollback.ps1` reads the gate from `$rollbackCommit` in `lib.ps1` (the release commit) and requires its pinned
SHA-256 `965f09e10a3d8fa24796f4273e4c4b1aa2b6d1aad6634ae0756cc543e3e42f67`.

1. The Worker must already be on 66614312 (R-W done). `rollback.ps1` asks you to type `YES` to confirm.
2. **Mandatory data export first.** The rollback drops verified numbers and transfer results; leads and enquiries
   stay. Owner types `APPROVE EXPORT 20261216090000 ROLLBACK`, then:

        powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\chdha\clickai-backups\a-20261216090000\export.ps1 -Mode rollback

   It writes `leads-transfer-results.csv` (the query from the rollback file's header plus every lead still
   `initiated`/`not_transferred`), `agent_configs-verified.csv`
   and a pg_dump of both tables, each checked as in 2.2, plus `COMPLETE.json`. The export must be younger than 6 h.
3. Owner types in chat `APPROVE MIGRATION ROLLBACK 20261216090000`. The runner writes the SQL approval into a copy
   of the pinned `docs/gate-outbound-rollback-20261216090000.sql`, exactly `ROLL BACK 20261216090000`.
4. Run:

        powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\chdha\clickai-backups\a-20261216090000\rollback.ps1 -DryRun
        powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\chdha\clickai-backups\a-20261216090000\rollback.ps1

   Expected:
   - `rolled_back`, latest `20261215090000`, history 95;
   - new columns, constraints and index gone;
   - the outcome check back to the old list: `previous_schema_restored: true`;
   - `existing_data_unchanged: true`: every lead and enquiry kept, only `initiated`/`not_transferred` became `attempted`;
   - a `ROLLBACK_DROPS` notice whose counts are all in the export;
   - leads not fewer.
5. Its post-check (`check.sql`) matches the pre-migration state.

Stop conditions (R-M):
- the export is missing, stale, or smaller than the current transfer data;
- the corrected gate is not committed (`$rollbackCommit` empty) or its hash differs;
- the latest migration is not `20261216090000` (the gate refuses);
- any `GATE_20261216090000_ROLLBACK_*` refusal or a lock timeout (the whole transaction rolls back; diagnose, never edit the gate);
- the Worker is still on the `<RELEASE>` code.

### Rollback order overall
Sarvam deployment (not changed in this release) → Worker (R-W) → migration (R-M).

---

## Not part of this release (each a separate approval)
- VAA-000005 pilot: add `handoff_transfer_attempt` variable, `save_enquiry` `transfer_attempt` body value +
  save mapping, `transfer_ready` true (Sarvam console, credential kept), enable the core `call_transfer` tool,
  commit draft v4, move the deployment, supervised test call, number verification.
- Updating `docs/production-deployment-runbook.md` and `docs/handoff-enquiries.md:120` (wrongly says
  `call_transfer_config` enables the `call_transfer` tool).
- Any other tenant, Smile Dental, outbound or campaigns.
