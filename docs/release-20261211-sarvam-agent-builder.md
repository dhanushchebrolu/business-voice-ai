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

| Worker variable                                     | Turns on                                                                                                              | Unset                             |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `SARVAM_SHARED_CONNECTION_ID`                       | A paid customer's job registers the platform's shared Sarvam connection by itself                                     | An admin registers the connection |
| `PROVISIONING_NUMBER_MODE` = `pool`                 | A free Sarvam number from the pool is assigned by itself                                                              | An admin assigns the number       |
| `PROVISIONING_NUMBER_MODE` = `purchase`             | As `pool`; an empty pool buys one Vobiz number for a setup-fee customer (**spends money**, at most once per customer) | No purchase                       |
| `RESEND_API_KEY` + `EMAIL_FROM` (secret + variable) | The "your AI receptionist is live" email to the workspace owners, with the in-app notice                              | In-app notice only                |

Number confirmation runs whenever Sarvam is connected. It checks the number with Sarvam and
onboards it on the connection only if the provider account already holds it.

## Rollback

- Code: the runbook's recovery (S1, then S0). The store tables can stay; old code ignores them.
- Migration: rollback gate, phrase `ROLL BACK 20261211090000`. Only loses the stored Sarvam
  sign-in.
- Secret: deleting it only disconnects the builder (`wrangler versions secret delete`, which also
  makes a new version: deploy it the same way).
