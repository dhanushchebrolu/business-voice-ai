# Razorpay: security review and Test Mode verification plan (2026-12-01)

Branch `feature/razorpay-integration`, local only. Nothing pushed, merged, deployed or run against production. Nothing in this document has been run with Razorpay credentials yet.

## 1. Security review findings

Scope: the full branch diff against `origin/main` (51 files), covering tenant isolation, mode isolation, webhooks, credential encryption, OAuth lifecycle and payment-link creation.

### Fixed on this branch (with tests)

| #   | Severity                      | Finding                                                                                                                                                                                                                                                                                                                           | Fix                                                                                                                                                             |
| --- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | Medium                        | Any workspace member (staff, viewer) could **disconnect** a Razorpay connection, which now also revokes access at Razorpay                                                                                                                                                                                                        | Disconnect is owner/admin only (`razorpay.functions.ts`)                                                                                                        |
| F2  | Medium                        | Replacing a connection kept the previous one's state. Connecting **different** API keys (possibly another merchant account) over a connection AI agents used kept `use_for_agents` (a confirmed live approval could carry over to a new account). Switching OAuth → API key kept the old `razorpay_account_id` and merchant names | Agent approval is kept only for the same key id (API key) or same `razorpay_account_id` (OAuth); otherwise it resets. API-key connections clear identity fields |
| F3  | Low                           | Per-connection webhook answered 404 for an unknown id but 401 for a real id with a bad signature, which revealed which connection ids exist                                                                                                                                                                                       | Malformed id, unknown id, no secret and bad signature all return the same 401                                                                                   |
| F4  | Low (privacy)                 | A merchant's webhook also reports payments ClickAI did not create (the merchant's own links and customers). Their full payloads were stored                                                                                                                                                                                       | Unmatched events keep `payload = {}`                                                                                                                            |
| F5  | Medium (availability)         | Refresh race: a worker could mark a connection REAUTH_REQUIRED while another's successful refresh was in flight. The successful write then stored valid tokens but left the status REAUTH_REQUIRED, so the merchant would have been asked to reconnect for nothing                                                                | A successful compare-and-swap refresh also sets `connection_status = CONNECTED` (section 2)                                                                     |
| F6  | Low (hardening, pre-existing) | AES-256-GCM decrypt accepted any non-empty auth tag. Node then verifies truncated tags, weakening tamper detection                                                                                                                                                                                                                | Tag must be exactly 16 bytes (`authTagLength: 16`)                                                                                                              |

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

| Case                                                                                      | Before this review                                                                                                                                                                                                                | Now                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A and B refresh with the same token; Razorpay accepts A, rejects B (documented behaviour) | B re-reads up to 3× (~0.4 s), finds A's pair, uses it. **But** if A's database write took longer than B's re-read window, B marked REAUTH_REQUIRED and A's later write left the status stuck at REAUTH_REQUIRED with valid tokens | Same, but A's successful write restores CONNECTED (F5). Worst case: requests between B's mark and A's write fail with "reconnect" for well under a second. Nothing is lost and no wrong token is used |
| Razorpay accepts **both** A and B (contradicts the docs)                                  | The compare-and-swap loser's pair is discarded. If Razorpay then honours only the newest refresh token, the stored one is dead, the next refresh (~90 days later) fails, and the merchant must reconnect                          | Unchanged. The outcome is a forced reconnect, never a wrong-tenant or wrong-mode token                                                                                                                |
| Worker dies after Razorpay answered, before the database write                            | Stored refresh token is dead; next refresh → REAUTH                                                                                                                                                                               | Unchanged. No lease can prevent this; only reconnecting recovers                                                                                                                                      |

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

Legend: **[you]** = your action in Razorpay's test dashboard or your browser; **[run]** = command run in the worktree folder (by you, or by me once you say the file is in place); expected result in _italics_. No customer details are used, Razorpay's SMS/email are off, and nothing is sent through WhatsApp.

### Part A: credentials and the Razorpay API (keys from file A)

1. **[run]** `node --experimental-strip-types scripts/razorpay/check-test-mode.ts verify`. _`OK key rzp_test_… accepted` and `OK a wrong secret is rejected`._
2. **[run]** `… check-test-mode.ts create`. _`OK created plink_… status=created` plus an `https://rzp.io/…` link. ₹1, test mode._
3. **[run]** `… check-test-mode.ts status plink_…`. _`razorpay=created clickai=PENDING`._
4. **[you]** Open the link and pay with one of Razorpay's **test-mode** payment methods (Razorpay docs → Test Card / UPI details). No real money moves in test mode.
5. **[run]** `… status plink_…` again. _`razorpay=paid clickai=CAPTURED amount_paid=100`._
6. **[you]** In the Razorpay **test** dashboard → Payment Links, confirm the link shows Paid and that no SMS or email was sent (notify off).

### Part B: the ClickAI app, locally (file B + local stack)

7. **[run]** Start the local Supabase stack from this worktree, apply all migrations, and seed the fake user, organization and business. _Migration `20261207090000` applies cleanly._
8. **[run]** Start the app: `npx vite dev --port 8088 --mode development`. Sign in as the fake user at `http://localhost:8088`.
9. **[you]** Integrations → Razorpay → **Test** → _Connect with API keys_. Type the test Key ID and Secret yourself, and paste the webhook secret from file A into the dialog's webhook field. _Test row shows Connected + your `rzp_test_` key id; Live row stays Not connected._
10. Negative checks in the same dialog:
    - 10a **[you]** A `rzp_live_` key in the **Test** dialog. _Inline error; Connect disabled._
    - 10b **[you]** A wrong secret. _"Razorpay rejected this Key ID and Key Secret"; nothing stored._
11. **[run]** A database check on the local stack. _`razorpay_connections`: mode `test`, `auth_type` `api_key`, `encrypted_credentials` and `encrypted_webhook_secret` start with `razorpay_cred.v1.` and don't contain the secret._
12. **[you]** Verify on the card. _Connected._
13. **[you]** Payments → Create payment link:
    - Mode Test (default; Live disabled with "not enabled" text);
    - ₹1;
    - description "verification";
    - no customer.
      _Link shown; history row Test / PENDING; nothing sent._
14. **[you]** Double-click Create, or retry. _One link only (idempotency)._
15. **[you]** "Check with Razorpay" on the row. _Toast: PENDING._
16. **[you]** Pay the link with a Razorpay test method (as step 4).
17. **[run]** `… check-test-mode.ts webhook plink_… <connection id from step 11>`. This signs a `payment_link.paid` event built from Razorpay's real data with your webhook secret and posts it to the **local** app. _1 → 200 `captured`; 2 → 200 `duplicate`; 3 → 401._
18. **[you]** Payments page. _Row CAPTURED._ **[run]** database check: _one `payment_webhook_events` row for the event; status never regresses._
19. **[run]** Mode/tenant isolation spot checks against the local database:
    - a payment row with mode `live` pointing at the test connection is rejected by the FK;
    - `RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED` unset makes a live link impossible even through the server function.
20. **[you]** Disconnect Test. _Credentials cleared; Live unaffected; history kept._

### Part C: optional, needs your separate approval

21. Real webhook delivery from Razorpay needs a public HTTPS URL for the local app (for example a temporary tunnel), plus the webhook added in the Razorpay **test** dashboard (Account & Settings → Webhooks, events `payment_link.paid`, `payment_link.partially_paid`, `payment_link.expired`, `payment_link.cancelled`, `payment.failed`). That exposes your local app to the internet and changes your Razorpay account's configuration, so I won't do it without you. Step 17 checks the same handler with a correctly signed event.
22. OAuth stays blocked on Razorpay Technology Partner approval (see `razorpay-integration-plan.md` §10).

## 5. Stop points

- Steps 1–6 need file A; steps 7–20 need file B and a local stack. Tell me when file A (or B) exists. I never need to see the values.
- Not part of this phase: live keys, live links, production, deploy, merge, push, WhatsApp.

## 6. Results and Part D (2026-12-01)

**Parts A–C passed.** Part C delivered a real Test Mode `payment_link.paid` event through a temporary tunnel: 200 in 1.4 s, request CAPTURED with payment and order ids, one ledger row. Learned: Razorpay accepts `trycloudflare.com` webhook URLs, and returns **no `order_id` when a link is created** (it arrives with the payment).

**Part D fixes (no migration):**

- **M1 refunds.** `refund.*` events are now handled before any other branch: they record `metadata.refund` (running refunded total, which only grows; full/partial; last refund id and status) and a note in the Payments page's Note column. Status is never changed, nothing is captured, no domain event. A refund in another currency is not recorded. Merchants should add `refund.processed` and `refund.failed` to the webhook (listed in the Integrations dialog).
- **M2.** The webhook secret must be at least 24 characters (server function, connection service and dialog). ClickAI generates 32. Existing connections are unaffected.
- **Data minimization.** `payment_webhook_events.payload` now keeps only the event name, account id, and each entity's ids, statuses, amounts and error codes. Payer email, phone, VPA, card details and notes are never stored. Processing always uses the signed raw body.
- **M3 (no change).** Unmatched events are acknowledged with 200 and keep `payload = {}`: they are the merchant's own payments, and a non-2xx would make Razorpay retry for 24 hours and then disable the webhook. A link's row is saved before its URL exists for any customer, so an unmatched event is never a race with ClickAI's own link.

**Known limits:**

- `payment.failed` usually can't be matched to a link (no link id on the payment, and no order id stored until a capture), so the "payment didn't go through" message is best effort. Status is unaffected either way.
- If the `payment_link.paid` webhook never arrives (it retries for 24 h) and the merchant fully refunds before the expiry job runs, the job's reconciliation can still record the capture, because Razorpay still reports the link as paid. The refund note stays visible.
- `payment_webhook_events` has no retention job. Rows are now small and hold no payer data.

**Dynamic pricing (2026-12-01).** A booking's payment link is always the booked service's current price (`services.price`, rupees → paise), read when the link is created (`createPaymentRequestForBooking`). A caller or AI figure is optional and only checked: if it differs from the current price, or the currency differs, the link is refused with `PRICE_CHANGED`. A booking with no service, or a service with no price, zero price or inactive, is refused with `INVALID_AMOUNT`. The service is looked up within the booking's own organization and business. Before this, the `request_payment` AI tool charged whatever amount the model passed. A link already sent keeps its price. A WhatsApp proposal quoted before a price change is refused at YES with the new price. Custom amounts exist only for dashboard links (owner/admin, ₹1 to ₹10,00,000, at most 2 decimals). There is no separate deposit or quotation amount, and the agent `create_payment_link` tool is not registered. Tests: `src/lib/payments/payment-request-service.pricing.test.ts`.

## 7. Pre-merge review (PR #6)

**Fixed:**

- **Webhook events were marked processed before they were handled.** The ledger row got `processed_at` as soon as the payment request was matched, before the capture or close ran. A Worker that died in between left the event looking finished, so Razorpay's retries were answered "duplicate" and the payment was never recorded. Standalone links have no reconciliation to catch that. Now an event is marked processed only after it was fully handled, or when it ends in a recorded rejection. A dead worker's event is taken over by the retry once the 60 s lease runs out.
- **Rollback accepted test-mode data.** The rollback refused only rows the old schema can't hold, but after dropping `mode` the old code treats every connection and link as live. It now also refuses while any test-mode connection or payment request exists.

**M1, fixed: OAuth connections bound to the user who started them.** The public callback used to redeem the state and exchange the code for whoever's browser arrived there. An attacker could start "Connect Razorpay" in their own workspace, send the authorization link to a merchant, and own a connection to the merchant's Razorpay account once the merchant approved it. Now:

- the callback (`callback.ts`) redeems nothing. It forwards the code and state in the URL fragment to `/app/integrations`, sent with no-store and no-referrer.
- the signed-in page removes them from the address bar and calls `completeRazorpayConnection` (authenticated).
- `completeRazorpayOAuthForUser` redeems the state only if it was issued to that same user (`consumeOAuthState(..., { userId })`, one atomic update). It then checks that the user is still owner or admin of the state's workspace and that the business still belongs to it. Only then is the code exchanged.
- Expired, replayed, made-up and other-provider states are refused before any exchange.

Tests: `src/lib/razorpay/razorpay-oauth-binding.test.ts`.

**Other integrations (not changed here):**

- **Instagram** (`src/routes/api/public/integrations/instagram/callback.ts`) has the same flaw: no binding between the callback and the user who started it.
- **Google Calendar** is protected against this lure by an HttpOnly state cookie that binds the callback to the browser that started it.
