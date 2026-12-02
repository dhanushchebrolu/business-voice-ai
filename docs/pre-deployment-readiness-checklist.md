# Pre-deployment readiness checklist

Written 2026-11-28 for the release in `production-deployment-runbook.md`. Tick every box before step 6
(upload); the "after deploy" column is checked in runbook steps 9 to 12.

**2026-12-02: the release commit changed.** Ticks below were earned on `4acfdf7` (2026-11-30) and on
production as it was then. Since then `main` was merged in and the migrations renumbered (`b6c06b0`),
and production moved to `93d8e40b` (Razorpay, 2026-12-01), then to `8d829f5b` (same code, B7 secret
deleted, 2026-12-02). Release identity and fallback ticks are
reset until the final `<RELEASE>`; the proof tables and production state need confirming again on it.

## Release identity

- [ ] Release committed on `feature/provisioning-phase4-master-agent` and pushed (runbook 1a, 1b).
      Was `4acfdf7` (2026-11-30); then `b6c06b0` (2026-12-02, main merged, migrations `20261208`–`10`);
      the documentation commit after it will be `<RELEASE>`.
- [ ] `scripts/ops/release-manifest.json` written last, its diff reviewed, and committed (runbook 1a):
      1,161 files at `b6c06b0`.
- [ ] `Test` and `Voice agent` CI runs green for that commit (Node 22, PostgreSQL on the CI runner):
      `b6c06b0`: Test run 46818153383 green (Voice agent did not run: its paths were unchanged).
- [x] Pinned runtime present (`npx -y workerd@1.20261123.1 --version`, runbook 1c): in npm's cache.
- [ ] `node scripts/ops/release-preflight.mjs release <RELEASE>` accepted in a clean worktree
      (`b6c06b0` accepted 2026-12-02 in `.claude/worktrees/provisioning-on-main`).
- [ ] `<RELEASE>` and `<LIVE>` recorded outside the repository (`<LIVE>` since 2026-12-02 10:10:01 UTC:
      `8d829f5b-209e-48cc-822c-76640cf52660`; never roll back to `93d8e40b`, `1ae64e26` or older).

## Fallback versions

- [ ] `scripts/ops/fallback.test.mjs` passes on `<RELEASE>` (21/21 on `4acfdf7`, 2026-11-30; passed in
      the full suite on `b6c06b0`).
- [ ] Rehearsed 2026-11-30 on `4acfdf7` with placeholder build values, nothing uploaded: build,
      safe mode, `fallback` and `build` all accepted. On the day: built with `scripts/ops/build-release.mjs`; `release-preflight.mjs fallback <RELEASE>` accepted
      after both builds, and `build <RELEASE>` again just before the release upload (step 6).
- [ ] `<S0>` and `<S1>` uploaded **before** `<NEW>`, ids recorded.
- [ ] Rehearsed on a throwaway Worker without real secrets: version overrides at 0% on the hostname
      used, switching between versions, cron during a split, and a secret change while the latest upload
      is not deployed.

  Rehearsed 2026-12-02 12:52–13:20 UTC (partly: see the last point) on a throwaway Worker with no
  secrets, no database and no outside calls; three versions of the same code (a release and two
  fallbacks), on its workers.dev hostname:
  - A version at **0% received no cron ticks**: 8/8 ticks during the 100/0 splits ran the 100% version;
    the 50/50 control shared them (2 of 4 each), so cron follows the deployment percentages.
  - **Durable Objects stayed on the 100% version during 100/0 splits**, also when the request reached
    the 0% version by override (40/40); at 50/50 they ran on both.
  - **Version overrides work only while the version is in the deployment**: once a fallback was
    removed, its override was ignored and the 100% version answered (20/20). Switching the 0% slot
    from one fallback to the other worked.
  - The throwaway Worker was **deleted** afterwards (its URL answers 404).
  - `klyro` stayed on `de760cc4` at 100% throughout; its version and deployment lists were identical
    before and after.
  - Not covered: the `clickai.in` hostname (step 9b checks it on the day) and a secret change while
    the latest upload is not deployed. A new cron trigger took about 10 minutes to fire the first
    time (not relevant to `klyro`, whose trigger exists).
  - `clickai.in` hostname: proven on `klyro` itself by step 9b (2026-12-02, next item). Still not
    rehearsed: a secret change while the latest upload is not deployed (covered only by the runbook's
    ban on secret or variable changes while a fallback is deployed).
- [x] Checked at 0% after the deploy (step 9b): 2026-12-02 15:40–15:44 UTC on `klyro`, release
      `de760cc4` at 100% in every deployment. With the override header on `clickai.in`: `<S1>`
      `0d51307a` answered `GET /auth` and an unauthenticated `POST /api/public/operator/mcp` with
      `503` + `x-clickai-mode: safe` (also on `app.clickai.in`) and passed the unauthenticated agent
      context `POST` to the application (`401`, no mode header); `<S0>` `728085d6` answered all three with
      `503` + `x-clickai-mode: stub`. Requests without the header got `200`/`401`/`401` throughout. All
      6 cron ticks (including one during each split) ran on `de760cc4`; 0 exceptions. After
      `de760cc4` alone at 100% (15:42:17 UTC) both overrides were ignored; the version list was
      unchanged.
- [ ] (Partly checked, 2026-11-30.) Confirmed in Sarvam: no live agent calls
      `/api/public/sarvam/client-context` or an unapproved tool (S1 refuses them); which hostname calls
      reach; lines and Sarvam-run campaigns can be paused; whether the API key can be revoked and what
      else uses it.

  Checked 2026-11-30 in the Sarvam console (indus.sarvam.ai), read-only, nothing saved:
  - Deployment "Smile Dental - Inbound" (`Smile-Denta-be071be0-703e`): Active, runs
    `Conversatio-9c6a04cd-3334` **v5**, number …0061; Pause is offered (row menu; detail page "Pause
    to edit"); result webhook host `clickai.in` (`/api/public/webhooks/telephony?provider=sarvam`).
    No Sarvam-run outbound campaigns.
  - Tools seen on the latest **drafts** (inbound "Smile Bright Dental Appointment Booking Agent" v6,
    outbound "Smile Dental Outbound" `Smile-Denta-a17cec18-1c23` v4): every ClickAI tool is on
    `https://clickai.in/api/public/sarvam/agent/context` or `…/agent/tools/` + one of
    `get_business_info`, `check_availability`, `book_appointment`, `request_callback`,
    `record_call_outcome`, all approved in S1; no `client-context`. The inbound draft also has a
    template tool "Send Reminder" posting to `https://postman-echo.com/post` (third party, not
    ClickAI).
  - Live **inbound v5** (committed, viewed read-only): seven HTTP tools. Six are ClickAI and approved:
    `clickai_business_context` → `/agent/context` (on start); `check_availability`,
    `book_appointment`, `get_business_info`, `request_callback` (during call); `record_call_outcome`
    (on end), all on `https://clickai.in/api/public/sarvam/agent/…`. The seventh is **`send_reminder`
    → `POST https://postman-echo.com/post`**, runs "during call", header `Content-Type:
application/json`, one body field `payload` that the model fills freely, "Include in context"
    off. It is still a callable tool in the live agent. The v5 prompt tells the agent it cannot send
    reminders, SMS, WhatsApp or e-mail and must never promise reminders; it never names the tool. No
    call logs were checked for it being called. **Open: remove it from the agent** (needs a new
    version and re-deploy, so the owner's approval; not done).
    - Phase A (owner-approved, read-only): Sarvam's call view shows no tool calls at all, so
      whether it ran can't be proven; none of the 14 calls on …0061 (Nov 13–25) mentions reminders,
      SMS, WhatsApp or the tool. Send Reminder has no Auth entry, so the ClickAI token was never
      attached to it.
    - Phase B (owner-approved, done 2026-11-30): "Revert to this version" on v5 committed the
      old draft as **v6** with the note "UNREVIEWED dual-direction draft that contains
      send_reminder: DO NOT DEPLOY v6", then opened v7 as an exact copy of v5 (checked). Only Send
      Reminder was removed; **v7 committed** ("v5 exactly, minus send_reminder"). Read back as
      committed: instructions, input and output variables, settings, system tools and all six
      ClickAI tools (fields, Body, Headers, Auth) match v5 exactly; each of the six uses Bearer auth
      with the workspace secret `CLICKAI_API_KEY`. Sarvam then opened a new v8 draft automatically (not edited).
      **The deployment is still on v5 (Active)**: switching it to v7 is Phase C, not done.
    - Phase C attempt (owner-approved, **aborted**, 2026-11-30): paused "Smile Dental - Inbound" at
      17:30:43 UTC; the console's Edit form (Actions → Edit, only while paused) accepted v7 but would
      not continue without an availability schedule ("Select at least one day"), while the live
      deployment has none. The owner chose to abort: the form was discarded unsaved and the
      deployment resumed at 17:40:49 UTC (about 10 minutes unanswered). Read back: Active, agent v5,
      +91…0061, 1 connection, Schedule "—", webhook still `clickai.in/…/telephony?provider=sarvam`.
      No call is listed after Nov 25. **Send Reminder is still live on v5.** Next option: change only
      `app_version` with the documented `PATCH …/deployments/{id}` that ClickAI's client already
      uses, which sends no schedule (needs a new plan and approval).
  - Live **outbound v2** (committed, viewed read-only): four tools, all ClickAI and approved:
    `clickai_business_context` → `https://clickai.in/api/public/sarvam/agent/context` (on start),
    `get_business_info` and `check_availability` (during call), `record_call_outcome` (on end) on
    `…/agent/tools/`. No `client-context`, no third-party URL.
  - Not verified: which of the
    five active Sarvam API keys the Worker uses (keys can be deleted and new ones created; the console
    shows no per-key usage).

## Safety changes approved by the owner on 2026-11-28

"CPC" is `src/lib/provisioning-concurrency.test.ts`, section 10.

Ticked 2026-11-30 for release commit `4acfdf7`: every proof in the tables below passed in CI run
46380151062 (full suite, and the PostgreSQL suites with no skip) and in `release-preflight.mjs release`.
A tick means the change is in the release and its automated proof passes, not that it was checked in
production (that is the "After deploy" column).

| Done | Change                                                                                                | Automated proof                                                             | After deploy (runbook)           |
| ---- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------- |
| [x]  | Pause, closure, suspend, release and inbound-off place a hold; only an explicit action lifts it       | CPC "an admin pause is a hold nothing automatic removes"                    | 11.6                             |
| [x]  | Inbound off pauses the Sarvam line and reads it back; inbound on resumes it                           | CPC "inbound off is enforced on the line"                                   | 11.6                             |
| [x]  | Resume refuses a number whose inbound is switched off                                                 | CPC "off pauses the deployment, reads it back, and holds it"                | 11.6                             |
| [x]  | Active, suspended and held numbers are not reassigned                                                 | CPC "suspended numbers and closed customers"; section 8 "H1"                | 11.7 (admin page refuses)        |
| [x]  | The provisioning job stops on a held number that is not live                                          | CPC "the job itself stops at a held number and says why"                    | 11.6                             |
| [x]  | The database refuses giving a closed customer a number or switching one on, even from old code or SQL | `closed_customer_outbound_guards.pg.test.ts` "numbers of a closed customer" | 9 (`outbound_guard`), 12.6       |
| [ ]  | Customers see that their line is paused or needs attention                                            | CPC (notice assertions); **screens not tested in a browser**                | 11.6, look at the customer pages |

## Fixes delivered with them

| Done | Fix                                                                                      | Automated proof                                                                                                                          | After deploy (runbook) |
| ---- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| [x]  | A closed or ineligible customer cannot reserve an outbound call                          | `closed_customer_outbound_guards.pg.test.ts` "outbound admission and dial authorization"                                                 | 12.6                   |
| [x]  | Every dial path needs a one-time database authorization, and fails closed                | same file "races with a closure"; `outbound-eligibility`, `sarvam-outbound-call`, `campaign-dispatch.behaviour`, `voice-agent-api` tests | 12.4, 12.6             |
| [x]  | A failed pause, closure, suspend, release or inbound-off stays marked "line unconfirmed" | CPC "a failed suspend or release never looks finished or fine"                                                                           | 14 (monitor)           |
| [x]  | A resume Sarvam does not confirm warns and keeps the hold                                | CPC "a resume Sarvam does not confirm is reported and keeps the hold"                                                                    | 11.6                   |

## Earlier safety changes in the same release

Part of the release commit. Described in `number-and-customer-safety.md` or by their commits; the
owner's approval of these individually is **not recorded** here.

| Done | Change                                                                                     | Automated proof                                                     |
| ---- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| [x]  | Activate is the only way back from a suspension, and needs an assigned, unambiguous number | section 9 "Activate: assigned, unambiguous"                         |
| [x]  | Direction switches check owner, lock and customer                                          | section 9 "direction switches"                                      |
| [x]  | Suspend and release finish only once Sarvam confirms the line is silent                    | section 8 "H2"                                                      |
| [x]  | Closure is saved first, pauses campaigns and lines; reopening restores nothing by itself   | section 9 "closing a customer"                                      |
| [x]  | The sweep continues only jobs a person started or retried under this release               | `provisioning-auto-continue.test.ts`                                |
| [x]  | `BYPASS_BILLING_GATES` never opens a closed customer (and must be absent in production)    | `feature-gate.server.test.ts`                                       |
| [x]  | Changes to one deployment are serialized; live or switched-off numbers are not changed     | sections 1, 2 and 5 of `provisioning-concurrency.test.ts`           |
| [x]  | A reassigned number takes nothing of its previous customer with it                         | section 7; `provisioning-isolation.test.ts`                         |
| [x]  | Bridge tokens are limited to one customer, job and role                                    | `operator_bridge_token_scope.pg.test.ts`, `operator-bridge.test.ts` |
| [x]  | The setup wizard saves once, atomically, per customer                                      | `business_setup_save.pg.test.ts`                                    |
| [x]  | Provisioning starts on a complete submission, never on payment                             | `onboarding-trigger.test.ts`                                        |

## Release safety work M1 to M5 (local evidence, 2026-11-30)

Committed as `4acfdf7`, pushed, CI green (runs 46380151062 and 46380151202), release preflight
accepted. Before that, built and checked locally. "Local" is
this Windows machine; the PostgreSQL suites ran in a disposable Docker container (PostgreSQL 18.7,
Node 22, no network, worktree mounted read-only), the way CI runs them. Nothing touched production,
Cloudflare, Sarvam, Exotel or Vobiz.

| Done | Change                                                                                                        | Automated proof                                                                                                                                                   | Local evidence                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [x]  | M1: release preflight, tamper checks, fallbacks, build integrity, startup smoke                               | `scripts/ops/*.test.mjs`; `release-preflight.mjs` (static checks and safety tests)                                                                                | 259/259; release, S1 and S0 started in the pinned runtime `1.20261123.1`                |
| [x]  | M2: Sarvam campaign emergency stop, customer closure                                                          | `sarvam-campaign-safety.test.ts`; `closed_customer_outbound_guards.pg.test.ts`                                                                                    | both pass; the PostgreSQL file ran in full (no skips)                                   |
| [x]  | M3: pause, opt-out, do-not-call, test-number list, final dial authorization                                   | `outbound-pause-optout.server.test.ts`; `outbound-eligibility`, `sarvam-outbound-call`, `campaign-dispatch.behaviour`; admission and do-not-call PostgreSQL files | all pass                                                                                |
| [x]  | M4: another customer's agent or connection is never dialled through                                           | `sarvam-outbound-call.server.test.ts`, `campaign-dispatch.behaviour.test.ts` (each fails if its guard is removed)                                                 | pass; guard-removal checked                                                             |
| [x]  | M5: Smile Dental is a protected live customer: ClickAI can make it quieter, never change it (see the runbook) | `src/lib/protected-customers.test.ts` (37 tests; pinned, a release safety test)                                                                                   | 37/37; each of the 37 guard sites fails the tests when removed; preflight refuses edits |

Validation on 2026-11-30, all local:

- Voice agent: 29 spec files, 698/698; `voice-agent-api.test.ts` 191/191 (dependencies from the
  lockfile, install scripts not run).
- PostgreSQL: 630 tests, 621 passed, 9 skipped (the real-PostgREST checks, which CI also skips: no
  `POSTGREST_BIN`). The release rehearsal applied the four pending migrations through their gate
  scripts in order, rolled them back newest first and applied them again: 13/13.
- Fixed while validating (test portability only, no product change): two voice-agent specs that failed
  only on Windows (path separators; `USERPROFILE`), and a PostgreSQL test whose sort order depended
  on the database locale (`COLLATE "C"`).
- Still needed: the `Test` and `Voice agent` CI runs on the release commit (runbook 1c). The
  real-PostgREST checks have not run anywhere.

## Production state (runbook steps 2 to 4, on the day)

Read again on 2026-12-02, read-only (first read 2026-11-30); repeat after any production change before
step 6. The Workers Builds API refuses the Wrangler token (403), so the build switches are read in the
dashboard.

- [x] Automatic builds still disabled: production "Disable builds" on, no deploy hooks, "Builds for
      Preview branches" off (dashboard, 2026-12-02). Live version as expected: `8d829f5b` at 100%
      (deployed 2026-12-02 10:10:01 UTC by the B7 deletion), 30 bindings, compatibility date
      `2026-09-16`, cron every minute, no other upload since.
- [x] Read-only checks run and every required value holds (step 4 table), 2026-12-02: system identifier
      `7678069749886157684`, PostgreSQL 17.6, latest migration `20261207090000`, the 13 versions since
      `20261123090000` exactly the repository's, the four release migrations unapplied (outbound guard
      `false`/`0`), payment enforcement and emergency stop off, 0 bridge tokens, no mapping difference.
      Smile Dental's numbers fingerprint is now `a40e2a77…` (outbound off and the 2026-12-01
      re-verification); agents, businesses and credentials unchanged. Output kept outside the repository.
- [x] `closed_customer_numbers` saved, with who will settle each line after the deploy: none.
- [x] Campaign dispatch off; `OUTBOUND_PILOT_RESTRICTION`, payment enforcement and other switches
      recorded and unchanged: `CAMPAIGN_DISPATCH_ENABLED` and `OUTBOUND_PILOT_RESTRICTION` bound
      (values not readable), payment enforcement off, emergency stop off.
- [x] `BYPASS_BILLING_GATES` absent.
- [x] Hex-named binding (B7, Appendix A2) **permanently deleted** 2026-12-02 (owner-approved; deferred on
      2026-11-30, then decided before step 6). No code or git history refers to the name; the Exotel
      console lists no API key to revoke. Dashboard "Delete & Deploy" deployed `8d829f5b`: 31 → 30
      bindings (only that secret removed), code identical to `93d8e40b` (script etag and handlers),
      same plain-text values and runtime; sites HTTP 200; live tail 2 requests + 1 cron, all `ok`, 0
      exceptions. Never roll back to `93d8e40b`, `1ae64e26` or older: they still carry it.
- [x] Smile Dental's outbound calling switched off on …0061 before the release (owner decision,
      2026-11-30 08:52 UTC; audited `NUMBER_OUTBOUND_SET`); inbound, deployment, agents and
      credentials verified unchanged. `open_provisioning_jobs`: one waiting Smile Dental job
      (`waiting_for_voice_language`, `admin_retry`) that the sweep never continues.

## Backup

**Step 5: done 2026-12-02 (R1–R4).** Production still lists no backup of its own (B2). If production
changes before step 7, take and check a new backup of that day first.

- [x] Practice dump and restore rehearsal (R1–R2), lock durations recorded (owner-approved,
      2026-12-02): dump `C:\Users\chdha\clickai-backups\practice-20261202-1121`, checksums verified;
      restore identical to production (102/102 counts, `auth.schema_migrations` 85 = 85; 179 foreign
      keys, 0 orphans; schema and privileges byte-identical with the default-privilege step); four gates
      applied, verified, rolled back and applied again, about 1 s each. Evidence:
      `C:\Users\chdha\clickai-backups\r2-evidence-20261202`.
- [x] Backup of the day taken (R4, owner-approved, 2026-12-02 13:18 local):
      `C:\Users\chdha\clickai-backups\release-20261202-1318`, pre-check passed (production, read only,
      `20261207090000`, PostgreSQL 17.6), 8 checksums verified; `schema.sql` byte-identical to R1's.
- [x] Restore checked (part B steps 1–5 on the R4 dump): 102/102 counts, `auth.schema_migrations` 85 =
      85, history 87 rows ending `20261207090000`, 179 foreign keys 0 failing, schema and privileges
      byte-identical. The four migrations were applied, rolled back and applied again on the R1 copy,
      whose schema is byte-identical to R4's; durations about 1 s each. Evidence:
      `C:\Users\chdha\clickai-backups\r4-restore-evidence-20261202`.
- [ ] Second, encrypted copy on another device: **postponed by the owner (2026-12-02)**; the backups
      are on the internal disk only (`D:` is the same disk).
- [ ] Encryption keys confirmed to be in the password manager.

## Decisions and people

- [x] (Accepted by the owner 2026-11-30.) The owner accepts that after step 8 there is no full-function rollback: only S1, S0 and fix
      forward (runbook step 15).
- [ ] (Not scheduled yet, 2026-11-30.) Quiet period agreed; the person running the release and the person approving are available.
- [x] Emergency stop files and admin access checked (2026-11-30, read-only): the stop is the
      database setting `outbound.calling_paused`, run from the Supabase SQL editor with the
      `docs/outbound-emergency-stop-*.sql` files (not an Admin switch). Status file: installed, private,
      off, last changed 2026-11-20; no open or outcome-unknown outbound calls. Owner signed in to the
      SQL editor and to ClickAI platform admin (overview and Phone numbers pages load).
- [x] (Accepted by the owner 2026-11-30.) The owner accepts that, while Smile Dental is protected, anything that restores or changes its
      line (resume, re-enable, remove a hold, re-verify, new credential, webhook rotation, test
      callers) needs a reviewed code change and a release first; only containment works without
      one; Smile Dental itself cannot publish or roll back an agent version meanwhile (runbook,
      "Protected customers").
- [x] (Accepted by the owner 2026-11-30.) Accepted: the protection does not stop changes in the Sarvam or Vobiz consoles or by SQL.
- [x] (Accepted by the owner 2026-11-30.) Open known risks read and accepted:
  - a call authorized just before a closure is still sent; calls in progress cannot be ended;
  - unconfirmed lines are not retried automatically;
  - a server crash between a Sarvam resume and the database record can leave them out of step;
  - number metadata writes outside the lock can interrupt a change in progress;
  - changes in the Sarvam console or by SQL to a line are not prevented;
  - nothing has run against real Sarvam or Vobiz;
  - the fallbacks do not stop Sarvam answering lines or running its own campaigns, and S1 has not
    completed a real call or booking.
