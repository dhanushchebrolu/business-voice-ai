# Release 20261211: Sarvam agent builder and payment-started provisioning

Prepared 2026-12-03. **Nothing here has been run in production.** Every numbered step needs the
owner's explicit approval, given for that step.

## What it ships

- Code: payment → provisioning job → scheduled agent builder → deployment, verification,
  activation → customer notified (`docs/provisioning-automation-audit-2026-12-03.md` §10–11).
- Migration `supabase/migrations/20261211090000_sarvam_mcp_connection.sql`: two service-role-only
  tables (`sarvam_mcp_connections`, `sarvam_mcp_oauth_states`). Rollback:
  `docs/production-rollback-20261211090000-sarvam-mcp-connection.sql`. Gates (generated, checked
  by the preflight): `docs/gate-outbound-{execute,verify,rollback}-20261211090000.sql`.
- One new Worker secret: `SARVAM_MCP_TOKEN_KEY`.

The release tooling now treats `20261210090000` as applied and `20261211090000` as the only
pending migration (`scripts/ops/release-sql.mjs`).

## Order, and why

The migration only adds two tables the running code never reads, so it can go before the
deploy. Without it, or without the secret, the new code works and the admin screen says the
connection store is not installed / not configured; nothing is built.

1. Preflight on the release commit (pushed to `feature/provisioning-phase4-master-agent`):
   `node scripts/ops/release-preflight.mjs release <full sha>` → `Release commit accepted`; CI
   green.
2. Backup per the runbook (R4 procedure).
3. Apply the migration through its gate, approval phrase `APPLY 20261211090000`, then run the
   verify gate (`all_pass`). Same runner as step 7 of the 2026-12-02 release.
4. Build and upload as in `docs/production-deployment-runbook.md` step 6 (S0, S1, `<NEW>`).
5. **Secret, on the uploaded version only (does not deploy anything):**

   ```powershell
   node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx -y wrangler@4.168.0 versions secret put SARVAM_MCP_TOKEN_KEY --name klyro --message "release <RELEASE> + SARVAM_MCP_TOKEN_KEY"
   ```

   The value goes from the generator straight into Cloudflare: it is never printed, typed or
   stored. This makes a new version `<NEW2>` = `<NEW>` + the secret. Use `<NEW2>` for every later
   step. Its bindings must equal the live version's plus exactly one secret
   (`SARVAM_MCP_TOKEN_KEY`, 31 bindings). No backup of the key is needed: if it is lost or
   rotated, the stored Sarvam sign-in can no longer be read and an admin presses "Connect Sarvam"
   again (nothing else uses it).
   Never use `wrangler secret put` (it deploys at once) and never set it while a fallback is
   deployed (runbook, "Never").

6. Deploy `<NEW2>` at 100% (runbook step 8 and 9 checks).
7. An admin signs in: Admin → Provisioning → "Connect Sarvam". The status shows connected, with
   "renews automatically" when Sarvam issued a refresh token.

## Optional settings (all off by default; each needs the owner's approval to turn on)

None of these is needed for this release. Unset, the code behaves exactly as before.

| Worker variable                                     | Turns on                                                                                                                                                                   | Unset                             |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `SARVAM_SHARED_CONNECTION_ID`                       | A paid customer's job registers the platform's shared Sarvam connection by itself                                                                                          | An admin registers the connection |
| `PROVISIONING_NUMBER_MODE` = `pool`                 | A free Sarvam number from the pool is assigned by itself                                                                                                                   | An admin assigns the number       |
| `PROVISIONING_NUMBER_MODE` = `purchase`             | **Do not set** until a real Vobiz purchase has been verified by hand (owner decision 2026-12-03). Would buy one Vobiz number per setup-fee customer when the pool is empty | No purchase                       |
| `RESEND_API_KEY` + `EMAIL_FROM` (secret + variable) | The "your AI receptionist is live" email to the workspace owners, with the in-app notice                                                                                   | In-app notice only                |

Number confirmation runs whenever Sarvam is connected. It checks the number with Sarvam and
onboards it on the connection only if the provider account already holds it.

## Worker request limit (found live 2026-12-03)

Cloudflare caps the outgoing requests of one Worker invocation (50 on the Workers Free plan;
every Supabase query and Sarvam call counts). One cron tick runs all due jobs in one
invocation. On 2026-12-03 the VAA-000005 job's resume hit the cap (`Too many subrequests by
single Worker invocation`): every later request failed, so the attempt could not record its
result and the job stayed "running" until the 10-minute stale window.

Measured in the provisioning tests: one resume that ends waiting needs 37-48 requests, the
deploy-verify-activate attempt about 99, plus about 6 for the business snapshot. An agent
build makes dozens of Sarvam calls. These cannot fit in 50 on any split of the tick.

Since the scheduler-budget fix, the provisioning sweep (45 s job timeout) starts an attempt only
with at least 10 s and 120 requests left, the number pass with 40, the agent build with 150.
Otherwise it logs `provisioning_sweep:deferred` and leaves the job untouched for a later tick.

| Worker variable    | Meaning                                                                                  | Unset |
| ------------------ | ---------------------------------------------------------------------------------------- | ----- |
| `SUBREQUEST_LIMIT` | The plan's per-invocation request cap. Set it to the Workers Paid limit after an upgrade | 50    |

On the Free plan automatic provisioning therefore waits (deferred, never stranded). Running it
needs Workers Paid (an owner decision: it costs money) and `SUBREQUEST_LIMIT` set to that plan's
cap. The admin buttons (Retry provisioning, Build agent) run in one request and have the same cap.

Confirmed on the Cloudflare dashboard 2026-12-03: the account is on Workers Free (50 subrequests
per request, 10 ms CPU). Workers Paid: 10,000 by default, raised per Worker with
`"limits": { "subrequests": N }` in `wrangler.json` (wrangler 4.168 supports it; up to 10M).
`wrangler.json` sets no `limits`, so after an upgrade `SUBREQUEST_LIMIT` = `10000` matches. If
`limits.subrequests` is ever set, set `SUBREQUEST_LIMIT` to the same number. The counter sees every
`fetch` (Supabase and Sarvam both call the global `fetch` at call time); Durable Object calls are
not counted (separate internal-services cap) and provisioning makes none.

A crashed attempt (status "running" past the 10-minute stale window) is reclaimed by the sweep at
most twice in a row (`MAX_STALE_RECLAIMS`, counted by the claim itself). After that it stays
"stuck" in Admin → Provisioning, untouched, until a person presses Retry provisioning (which resets
the count). Log line: `provisioning_sweep:stale_parked`.

## The one per-customer manual step: Sarvam tool credentials

Owner decision (2026-12-03): ship with this step manual; do not wait for Sarvam's allow-list. Never
put a credential in a plain header or any tool field instead (see
`docs/sarvam-tool-credential-options.md`).

When the builder reaches `waiting_for_console_credentials`, Admin → Provisioning → "Sarvam agent
builder" shows, for that customer, without pressing anything:

- the Sarvam agent id to open and the credential name to select (the agent's own name, `clickai-<org8>-<agent8>`);
- the six tools, each marked "credential selected", "no credential yet", or "another credential:
  change it";
- when ClickAI last checked.

The person selects the credential on each tool and saves (no commit), then presses
**"Credentials selected: verify now"**, or waits: the scheduler re-checks every 5 minutes. Only when
all six tools carry this customer's own secret does ClickAI commit the agent, verify the committed
version, register it, and continue the same provisioning job (deploy, verify, activate, notify).

## Approvals, in order (each one separately)

| #             | Approval                                                                                                                       | Effect                                                                             | Undo                |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ------------------- |
| A1            | Release commit = the pushed head of `feature/provisioning-phase4-master-agent` (preflight `Release commit accepted`, CI green) | Fixes what is deployed                                                             | —                   |
| A2            | Backup (runbook R4)                                                                                                            | Restore point                                                                      | —                   |
| A3            | Apply migration 20261211090000 through its gate (`APPLY 20261211090000`), then verify (`all_pass`)                             | Two empty service-role tables                                                      | Rollback gate       |
| A4            | Upload `<NEW>`, then add `SARVAM_MCP_TOKEN_KEY` to it (step 5) → `<NEW2>`                                                      | Nothing live yet                                                                   | Delete the version  |
| A5            | Deploy `<NEW2>` at 100%                                                                                                        | Payment-started provisioning, scheduled builder, number confirmation, owner notice | Runbook S1, then S0 |
| A6            | An admin presses "Connect Sarvam" and approves in Sarvam                                                                       | The scheduler can build agents                                                     | "Disconnect"        |
| A7 (optional) | `SARVAM_SHARED_CONNECTION_ID` = `849ed3bb-19-78b32c04-9245`                                                                    | Connections registered by themselves                                               | Remove the variable |
| A8 (optional) | `PROVISIONING_NUMBER_MODE` = `pool`, after free Sarvam numbers are in the pool                                                 | Numbers assigned by themselves                                                     | Set `off`           |
| A9 (optional) | `RESEND_API_KEY` (secret) + `EMAIL_FROM` on a domain verified in Resend                                                        | Owner email when live                                                              | Remove them         |
| A10           | First real customer: approve that customer's provisioning, then do the console credential step                                 | First live customer                                                                | Per customer        |

Each variable or secret change makes a new Worker version that is deployed the same way as A4–A5.

## Rollback

- Code: the runbook's recovery (S1, then S0). The store tables can stay; old code ignores them.
- Migration: rollback gate, phrase `ROLL BACK 20261211090000`. Only loses the stored Sarvam
  sign-in.
- Secret: deleting it only disconnects the builder (`wrangler versions secret delete`, which also
  makes a new version: deploy it the same way).
