# Razorpay: security review and Test Mode verification plan (2026-12-01)

Branch `feature/razorpay-integration`, local only. Nothing pushed, merged, deployed or run against production. Nothing in this document has been run with Razorpay credentials yet.

## 1. Security review findings

Scope: the full branch diff against `origin/main` (51 files), covering tenant isolation, mode isolation, webhooks, credential encryption, OAuth lifecycle and payment-link creation.

### Fixed on this branch (with tests)

| # | Severity | Finding | Fix |
|---|---|---|---|
| F1 | Medium | Any workspace member (staff, viewer) could **disconnect** a Razorpay connection, which now also revokes access at Razorpay | Disconnect is owner/admin only (`razorpay.functions.ts`) |
| F2 | Medium | Replacing a connection kept the previous one's state. Connecting **different** API keys (possibly another merchant account) over a connection AI agents used kept `use_for_agents` (a confirmed live approval could carry over to a new account). Switching OAuth → API key kept the old `razorpay_account_id` and merchant names | Agent approval is kept only for the same key id (API key) or same `razorpay_account_id` (OAuth); otherwise it resets. API-key connections clear identity fields |
| F3 | Low | Per-connection webhook answered 404 for an unknown id but 401 for a real id with a bad signature, which revealed which connection ids exist | Malformed id, unknown id, no secret and bad signature all return the same 401 |
| F4 | Low (privacy) | A merchant's webhook also reports payments ClickAI did not create (the merchant's own links and customers). Their full payloads were stored | Unmatched events keep `payload = {}` |
| F5 | Medium (availability) | Refresh race: a worker could mark a connection REAUTH_REQUIRED while another's successful refresh was in flight. The successful write then stored valid tokens but left the status REAUTH_REQUIRED, so the merchant would have been asked to reconnect for nothing | A successful compare-and-swap refresh also sets `connection_status = CONNECTED` (section 2) |
| F6 | Low (hardening, pre-existing) | AES-256-GCM decrypt accepted any non-empty auth tag. Node then verifies truncated tags, weakening tamper detection | Tag must be exactly 16 bytes (`authTagLength: 16`) |

### Reviewed, no change needed
- **Mode isolation:** database composite FK (request mode = connection mode), immutable mode, key-prefix CHECK; `getRazorpayApiAuth` re-checks org, business and mode before handing out credentials. The live switch `RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED` is read per call, and unset means no live link anywhere.
- **Tenant isolation:** every server function derives the org from the session; the browser never passes a connection id for link creation; per-connection webhooks only touch that connection's requests and their own idempotency namespace.
- **Webhooks:** HMAC-SHA256 over the raw body with a constant-time compare, before parsing. Amount and currency are checked before CAPTURED; CAPTURED is never regressed; failed processing is retried. Partial payments (`partially_paid`) never capture.
- **Credentials:** key secret, OAuth tokens and webhook secret are encrypted. The customer column grant excludes both ciphertext columns (checked by PostgreSQL tests). No secret is returned, logged or put in a URL.
- **OAuth:** state is random, single-use and expiring, and carries the mode; the code exchange includes `mode`; there's no undocumented header; disconnect revokes; `authorization_revoked` is handled.

### Accepted / documented (not fixed)
- **A1.** A disconnected API-key connection keeps its **webhook secret**, so payments on links created before the disconnect still update. The secret can't move money.
- **A2.** Replacing API keys with another account's keys orphans status updates for that connection's still-open links (their webhooks are signed with the old secret). Razorpay key rotation also changes the key id, so the two can't be told apart. Close or let open links expire before switching accounts.
- **A3.** On the shared (OAuth) webhook route, the `account_id` cross-check runs only when the event carries `account_id`. Only Razorpay can sign those events.
- **A4.** If saving the row fails after Razorpay created the link, the link exists at Razorpay only. A retry with the same key is refused by Razorpay (same `reference_id`), not duplicated.
- **A5.** Encrypted values aren't bound to their row (no AAD). Swapping ciphertext between rows needs database write access, which is outside this threat model.
- **A6.** `resolveOrgId` takes a user's first membership. This is the app-wide pattern and predates this branch.

## 2. OAuth refresh concurrency: the documented shortcut

Facts: Razorpay rotates the refresh token on every refresh, and "the old refresh token expires immediately". An access token lasts about 90 days, so a connection refreshes roughly once every 90 days. Two refreshes can only collide when two requests for the same merchant run in the same ~1 s window at that moment.

| Case | Before this review | Now |
|---|---|---|
| A and B refresh with the same token; Razorpay accepts A, rejects B (documented behaviour) | B re-reads up to 3× (~0.4 s), finds A's pair, uses it. **But** if A's database write took longer than B's re-read window, B marked REAUTH_REQUIRED and A's later write left the status stuck at REAUTH_REQUIRED with valid tokens | Same, but A's successful write restores CONNECTED (F5). Worst case: requests between B's mark and A's write fail with "reconnect" for well under a second. Nothing is lost and no wrong token is used |
| Razorpay accepts **both** A and B (contradicts the docs) | The compare-and-swap loser's pair is discarded. If Razorpay then honours only the newest refresh token, the stored one is dead, the next refresh (~90 days later) fails, and the merchant must reconnect | Unchanged. The outcome is a forced reconnect, never a wrong-tenant or wrong-mode token |
| Worker dies after Razorpay answered, before the database write | Stored refresh token is dead; next refresh → REAUTH | Unchanged. No lease can prevent this; only reconnecting recovers |

**Verdict:** the remaining behaviour can't cause a token to be used for the wrong merchant or mode, or a payment to be wrong. Its worst outcome is a merchant asked to reconnect. A **refresh lease** (a `refresh_claimed_until` column claimed with a conditional update before calling Razorpay, so only one worker refreshes) would remove the double-success case. It isn't required before a test-mode pilot. I'd add it before scaling live OAuth to many merchants. It's a small migration plus about 30 lines, and needs your approval since it's a schema change.

## 3. What you need to provide (Test Mode only)

Never paste these into chat. Put them in files on your machine; every file below is gitignored (`*.local`).

**A. Razorpay-only checks (no ClickAI app needed).** Create `.env.razorpay-test.local` in `C:\Users\chdha\Downloads\business-voice-ai-staging\.claude\worktrees\razorpay-integration\`:

```
RAZORPAY_VERIFY_TEST_KEY_ID=rzp_test_...        # Razorpay Dashboard, TEST mode → Account & Settings → API Keys
RAZORPAY_VERIFY_TEST_KEY_SECRET=...
RAZORPAY_VERIFY_TEST_WEBHOOK_SECRET=...         # any string you choose; reused in part B
RAZORPAY_VERIFY_APP_URL=http://localhost:8088   # only used by the webhook step
```

The helper refuses any key id that isn't `rzp_test_…` and any app URL that isn't localhost.

**B. Full app path (local only).** These need a **local** Supabase stack with this branch's migrations, never production:
- `.env.development.local` in the same folder:
  - `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`: the **local** stack's values (printed by `supabase status`).
  - `RAZORPAY_CREDENTIAL_ENCRYPTION_KEY`: new, local only (`openssl rand -base64 32`).
  - Leave `RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED`, all `RAZORPAY_CLIENT_*` / `RAZORPAY_TEST_CLIENT_*` (OAuth) and `RAZORPAY_KEY_*` (ClickAI billing) **unset**.
- A local test user, organization and business. I can seed these with obviously fake values.

## 4. Exact Test Mode checklist

Legend: **[you]** = your action in Razorpay's test dashboard or your browser; **[run]** = command run in the worktree folder (by you, or by me once you say the file is in place); expected result in *italics*. No customer details are used, Razorpay's SMS/email are off, and nothing is sent through WhatsApp.

### Part A: credentials and the Razorpay API (keys from file A)
1. **[run]** `node --experimental-strip-types scripts/razorpay/test-mode-check.ts verify`. *`OK key rzp_test_… accepted` and `OK a wrong secret is rejected`.*
2. **[run]** `… test-mode-check.ts create`. *`OK created plink_… status=created` plus an `https://rzp.io/…` link. ₹1, test mode.*
3. **[run]** `… test-mode-check.ts status plink_…`. *`razorpay=created clickai=PENDING`.*
4. **[you]** Open the link and pay with one of Razorpay's **test-mode** payment methods (Razorpay docs → Test Card / UPI details). No real money moves in test mode.
5. **[run]** `… status plink_…` again. *`razorpay=paid clickai=CAPTURED amount_paid=100`.*
6. **[you]** In the Razorpay **test** dashboard → Payment Links, confirm the link shows Paid and that no SMS or email was sent (notify off).

### Part B: the ClickAI app, locally (file B + local stack)
7. **[run]** Start the local Supabase stack from this worktree, apply all migrations, and seed the fake user, organization and business. *Migration `20261203090000` applies cleanly.*
8. **[run]** Start the app: `npx vite dev --port 8088 --mode development`. Sign in as the fake user at `http://localhost:8088`.
9. **[you]** Integrations → Razorpay → **Test** → *Connect with API keys*. Type the test Key ID and Secret yourself, and paste the webhook secret from file A into the dialog's webhook field. *Test row shows Connected + your `rzp_test_` key id; Live row stays Not connected.*
10. Negative checks in the same dialog:
    - 10a **[you]** A `rzp_live_` key in the **Test** dialog. *Inline error; Connect disabled.*
    - 10b **[you]** A wrong secret. *"Razorpay rejected this Key ID and Key Secret"; nothing stored.*
11. **[run]** A database check on the local stack. *`razorpay_connections`: mode `test`, `auth_type` `api_key`, `encrypted_credentials` and `encrypted_webhook_secret` start with `razorpay_cred.v1.` and don't contain the secret.*
12. **[you]** Verify on the card. *Connected.*
13. **[you]** Payments → Create payment link:
    - Mode Test (default; Live disabled with "not enabled" text);
    - ₹1;
    - description "verification";
    - no customer.
    *Link shown; history row Test / PENDING; nothing sent.*
14. **[you]** Double-click Create, or retry. *One link only (idempotency).*
15. **[you]** "Check with Razorpay" on the row. *Toast: PENDING.*
16. **[you]** Pay the link with a Razorpay test method (as step 4).
17. **[run]** `… test-mode-check.ts webhook plink_… <connection id from step 11>`. This signs a `payment_link.paid` event built from Razorpay's real data with your webhook secret and posts it to the **local** app. *1 → 200 `captured`; 2 → 200 `duplicate`; 3 → 401.*
18. **[you]** Payments page. *Row CAPTURED.* **[run]** database check: *one `payment_webhook_events` row for the event; status never regresses.*
19. **[run]** Mode/tenant isolation spot checks against the local database:
    - a payment row with mode `live` pointing at the test connection is rejected by the FK;
    - `RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED` unset makes a live link impossible even through the server function.
20. **[you]** Disconnect Test. *Credentials cleared; Live unaffected; history kept.*

### Part C: optional, needs your separate approval
21. Real webhook delivery from Razorpay needs a public HTTPS URL for the local app (for example a temporary tunnel), plus the webhook added in the Razorpay **test** dashboard (Account & Settings → Webhooks, events `payment_link.paid`, `payment_link.partially_paid`, `payment_link.expired`, `payment_link.cancelled`, `payment.failed`). That exposes your local app to the internet and changes your Razorpay account's configuration, so I won't do it without you. Step 17 checks the same handler with a correctly signed event.
22. OAuth stays blocked on Razorpay Technology Partner approval (see `razorpay-integration-plan.md` §10).

## 5. Stop points
- Steps 1–6 need file A; steps 7–20 need file B and a local stack. Tell me when file A (or B) exists. I never need to see the values.
- Not part of this phase: live keys, live links, production, deploy, merge, push, WhatsApp.
