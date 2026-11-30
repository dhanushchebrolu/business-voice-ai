# Pre-deployment readiness checklist

Written 2026-11-28 for the release in `production-deployment-runbook.md`. Tick every box before step 6
(upload); the "after deploy" column is checked in runbook steps 9 to 12. **Nothing is ticked yet.**

## Release identity

- [ ] Safety work committed on `feature/provisioning-phase4-master-agent` and pushed (runbook 1a, 1b).
- [ ] `scripts/ops/release-manifest.json` written last, its diff reviewed, and committed (runbook 1a).
- [ ] `Test` and `Voice agent` CI runs green for that commit (Node 22, PostgreSQL on the CI runner).
- [ ] Pinned runtime present (`npx -y workerd@1.20261123.1 --version`, runbook 1c).
- [ ] `node scripts/ops/release-preflight.mjs release <RELEASE>` accepted in a clean worktree.
- [ ] `<RELEASE>` and `<LIVE>` recorded outside the repository.

## Fallback versions

- [ ] `scripts/ops/fallback.test.mjs` passes on `<RELEASE>`.
- [ ] Built with `scripts/ops/build-release.mjs`; `release-preflight.mjs fallback <RELEASE>` accepted
      after both builds, and `build <RELEASE>` again just before the release upload (step 6).
- [ ] `<S0>` and `<S1>` uploaded **before** `<NEW>`, ids recorded.
- [ ] Rehearsed on a throwaway Worker without real secrets: version overrides at 0% on the hostname
      used, switching between versions, cron during a split, and a secret change while the latest upload
      is not deployed.
- [ ] Checked at 0% after the deploy (step 9b).
- [ ] Confirmed in Sarvam: no live agent calls `/api/public/sarvam/client-context` or an unapproved
      tool (S1 refuses them); which hostname calls reach; lines and Sarvam-run campaigns can be paused;
      whether the API key can be revoked and what else uses it.

## Safety changes approved by the owner on 2026-11-28

"CPC" is `src/lib/provisioning-concurrency.test.ts`, section 10.

| Done | Change                                                                                                | Automated proof                                                             | After deploy (runbook)           |
| ---- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------- |
| [ ]  | Pause, closure, suspend, release and inbound-off place a hold; only an explicit action lifts it       | CPC "an admin pause is a hold nothing automatic removes"                    | 11.6                             |
| [ ]  | Inbound off pauses the Sarvam line and reads it back; inbound on resumes it                           | CPC "inbound off is enforced on the line"                                   | 11.6                             |
| [ ]  | Resume refuses a number whose inbound is switched off                                                 | CPC "off pauses the deployment, reads it back, and holds it"                | 11.6                             |
| [ ]  | Active, suspended and held numbers are not reassigned                                                 | CPC "suspended numbers and closed customers"; section 8 "H1"                | 11.7 (admin page refuses)        |
| [ ]  | The provisioning job stops on a held number that is not live                                          | CPC "the job itself stops at a held number and says why"                    | 11.6                             |
| [ ]  | The database refuses giving a closed customer a number or switching one on, even from old code or SQL | `closed_customer_outbound_guards.pg.test.ts` "numbers of a closed customer" | 9 (`outbound_guard`), 12.6       |
| [ ]  | Customers see that their line is paused or needs attention                                            | CPC (notice assertions); **screens not tested in a browser**                | 11.6, look at the customer pages |

## Fixes delivered with them

| Done | Fix                                                                                      | Automated proof                                                                                                                          | After deploy (runbook) |
| ---- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| [ ]  | A closed or ineligible customer cannot reserve an outbound call                          | `closed_customer_outbound_guards.pg.test.ts` "outbound admission and dial authorization"                                                 | 12.6                   |
| [ ]  | Every dial path needs a one-time database authorization, and fails closed                | same file "races with a closure"; `outbound-eligibility`, `sarvam-outbound-call`, `campaign-dispatch.behaviour`, `voice-agent-api` tests | 12.4, 12.6             |
| [ ]  | A failed pause, closure, suspend, release or inbound-off stays marked "line unconfirmed" | CPC "a failed suspend or release never looks finished or fine"                                                                           | 14 (monitor)           |
| [ ]  | A resume Sarvam does not confirm warns and keeps the hold                                | CPC "a resume Sarvam does not confirm is reported and keeps the hold"                                                                    | 11.6                   |

## Earlier safety changes in the same release

Part of the release commit. Described in `number-and-customer-safety.md` or by their commits; the
owner's approval of these individually is **not recorded** here.

| Done | Change                                                                                     | Automated proof                                                     |
| ---- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| [ ]  | Activate is the only way back from a suspension, and needs an assigned, unambiguous number | section 9 "Activate: assigned, unambiguous"                         |
| [ ]  | Direction switches check owner, lock and customer                                          | section 9 "direction switches"                                      |
| [ ]  | Suspend and release finish only once Sarvam confirms the line is silent                    | section 8 "H2"                                                      |
| [ ]  | Closure is saved first, pauses campaigns and lines; reopening restores nothing by itself   | section 9 "closing a customer"                                      |
| [ ]  | The sweep continues only jobs a person started or retried under this release               | `provisioning-auto-continue.test.ts`                                |
| [ ]  | `BYPASS_BILLING_GATES` never opens a closed customer (and must be absent in production)    | `feature-gate.server.test.ts`                                       |
| [ ]  | Changes to one deployment are serialized; live or switched-off numbers are not changed     | sections 1, 2 and 5 of `provisioning-concurrency.test.ts`           |
| [ ]  | A reassigned number takes nothing of its previous customer with it                         | section 7; `provisioning-isolation.test.ts`                         |
| [ ]  | Bridge tokens are limited to one customer, job and role                                    | `operator_bridge_token_scope.pg.test.ts`, `operator-bridge.test.ts` |
| [ ]  | The setup wizard saves once, atomically, per customer                                      | `business_setup_save.pg.test.ts`                                    |
| [ ]  | Provisioning starts on a complete submission, never on payment                             | `onboarding-trigger.test.ts`                                        |

## Release safety work M1 to M5 (local evidence, 2026-11-30)

Built and checked in the release worktree only; **uncommitted, not pushed, no CI run yet**. "Local" is
this Windows machine; the PostgreSQL suites ran in a disposable Docker container (PostgreSQL 18.7,
Node 22, no network, worktree mounted read-only), the way CI runs them. Nothing touched production,
Cloudflare, Sarvam, Exotel or Vobiz.

| Done | Change                                                                                                        | Automated proof                                                                                                                                                   | Local evidence                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [ ]  | M1: release preflight, tamper checks, fallbacks, build integrity, startup smoke                               | `scripts/ops/*.test.mjs`; `release-preflight.mjs` (static checks and safety tests)                                                                                | 259/259; release, S1 and S0 started in the pinned runtime `1.20261123.1`                |
| [ ]  | M2: Sarvam campaign emergency stop, customer closure                                                          | `sarvam-campaign-safety.test.ts`; `closed_customer_outbound_guards.pg.test.ts`                                                                                    | both pass; the PostgreSQL file ran in full (no skips)                                   |
| [ ]  | M3: pause, opt-out, do-not-call, test-number list, final dial authorization                                   | `outbound-pause-optout.server.test.ts`; `outbound-eligibility`, `sarvam-outbound-call`, `campaign-dispatch.behaviour`; admission and do-not-call PostgreSQL files | all pass                                                                                |
| [ ]  | M4: another customer's agent or connection is never dialled through                                           | `sarvam-outbound-call.server.test.ts`, `campaign-dispatch.behaviour.test.ts` (each fails if its guard is removed)                                                 | pass; guard-removal checked                                                             |
| [ ]  | M5: Smile Dental is a protected live customer: ClickAI can make it quieter, never change it (see the runbook) | `src/lib/protected-customers.test.ts` (37 tests; pinned, a release safety test)                                                                                   | 37/37; each of the 37 guard sites fails the tests when removed; preflight refuses edits |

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

- [ ] Automatic builds still disabled; live version is the expected one.
- [ ] Read-only checks run and every required value holds (step 4 table).
- [ ] `closed_customer_numbers` saved, with who will settle each line after the deploy.
- [ ] Campaign dispatch off; `OUTBOUND_PILOT_RESTRICTION`, payment enforcement and other switches
      recorded and unchanged.
- [ ] `BYPASS_BILLING_GATES` absent.
- [ ] Hex-named binding dealt with (Appendix A2).

## Backup

- [ ] Backup of the day taken (`production-backup-and-restore-rehearsal.md`, part A).
- [ ] Restore rehearsal passed, including the four migrations; durations recorded (part B).
- [ ] Encryption keys confirmed to be in the password manager.

## Decisions and people

- [ ] The owner accepts that after step 8 there is no full-function rollback: only S1, S0 and fix
      forward (runbook step 15).
- [ ] Quiet period agreed; the person running the release and the person approving are available.
- [ ] Emergency stop files and admin access checked.
- [ ] The owner accepts that, while Smile Dental is protected, anything that restores or changes its
      line (resume, re-enable, remove a hold, re-verify, new credential, webhook rotation, test
      callers) needs a reviewed code change and a release first; only containment works without
      one; Smile Dental itself cannot publish or roll back an agent version meanwhile (runbook,
      "Protected customers").
- [ ] Accepted: the protection does not stop changes in the Sarvam or Vobiz consoles or by SQL.
- [ ] Open known risks read and accepted:
  - a call authorized just before a closure is still sent; calls in progress cannot be ended;
  - unconfirmed lines are not retried automatically;
  - a server crash between a Sarvam resume and the database record can leave them out of step;
  - number metadata writes outside the lock can interrupt a change in progress;
  - changes in the Sarvam console or by SQL to a line are not prevented;
  - nothing has run against real Sarvam or Vobiz;
  - the fallbacks do not stop Sarvam answering lines or running its own campaigns, and S1 has not
    completed a real call or booking.
