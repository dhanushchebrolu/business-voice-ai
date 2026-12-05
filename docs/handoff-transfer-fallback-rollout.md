# Failed-transfer fallback: rollout plan

Branch `feature/handoff-transfer-fallback`, based on the released `8511ebc` (Worker `31cf65d1`).
Design: `docs/handoff-enquiries.md`, "Failed-transfer fallback". **Nothing below has been run.**
Each gate needs the owner's approval.

## What changes

| Part                       | Change                                                                                                    | Takes effect                                       |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Migration `20261217090000` | `notifications.dedupe_key` + unique index per workspace; outcome `rejected` allowed                       | when applied                                       |
| Worker                     | `save_enquiry` queues one in-app notification and returns `followup_queued`; `rejected` mapping and label | when deployed, for every tenant                    |
| Agent template and prompt  | new CONNECT NOW line and `followup_queued` branches                                                       | only after each agent is rebuilt and re-registered |

## Order is safe either way

- Worker before migration: the notification insert fails on the missing column, `followup_queued`
  is false, the caller is promised nothing and the enquiry is still saved. No notification until
  the migration.
- Migration before Worker: the old Worker never writes `dedupe_key` (null never conflicts); the
  wider CHECK accepts all existing values.
- Old agents (template v4) ignore `followup_queued` and keep their current lines until rebuilt.

Recommended: migration first, then Worker, then agents one at a time.

## Gates

1. **F1 Review**: diff and tests (unit, API, real-PostgreSQL migration tests). Open a PR into the
   release branch, CI green. The release files (`scripts/ops/release-sql.mjs`/`.json`,
   `release-manifest.json`, the `20261217090000` gates, release tests) are prepared in the working
   tree; commit the manifest last, as its own `chore(release)` commit. Do not merge to `main` (main push auto-deploys).
2. **F2 Migration** (approval): additive, no backup needed. Apply `20261217090000` with
   the hash-pinned runner, verify: column, check and unique index exist, CHECK includes `rejected`, lead counts per
   tenant unchanged, Smile Dental untouched.
   Rollback: `docs/production-rollback-20261217090000-handoff-transfer-fallback.sql`, **after**
   rolling the Worker back, and **before** any rollback of `20261216090000` (that script does not
   know `rejected`).
3. **F3 Worker** (approval): build from the reviewed commit, `versions upload`, deploy 100%.
   Rollback target: `31cf65d1`. Check: a chat probe is NOT used (it would hide the next test
   call's event); read `/health` only.
4. **F4 VAA-000005 agent** (approval): rebuild draft v5 with the new template and prompt line,
   compare with v4 (only the handoff lines differ), commit, re-register. Rollback: register v4.
5. **F5 Supervised calls** (approval, test caller A, one at a time):
   - F5a team answers: caller hears the connecting line, transfer, audio both ways; one
     notification in VAA-000005 only; one lead.
   - F5b team rejects (decline the ring): record what the caller hears; lead/notification as F5a;
     sweep result (`initiated` unless Sarvam reports a leg status).
   - F5c team does not answer: same checks.
   - F5d caller declines the transfer: declined line (no callback promise), no notification, no
     transfer; then ask for a callback: one "callback requested" notification.
     In F5a–c the notification title is "Handoff follow-up — outcome unconfirmed"; mark the lead
     Contacted and confirm the follow-up prompt leaves its line. No outbound call or message.
     Each: Sarvam trace, read-only DB check (notifications count per org, leads, events), Smile
     Dental unchanged.
6. **F6 Other tenants**: rebuild each tenant's agent only with that tenant's approval; the
   Worker part already applies to all.

## Not done / open

- Ring timeout and busy/no-answer return: not supported by Sarvam (see design doc). Raise with
  Sarvam alongside the silent-audio ticket.
- Email/WhatsApp to the owner: not added (Resend unset in production). In-app only.
- `rejected` and busy/no-answer only appear if Sarvam starts reporting a leg status.
