# Razorpay merchant integration: audit and plan (2026-11-30)

Branch: `feature/razorpay-integration`, based on `origin/main` @ 3b8513e. No code has changed yet.

## 1. What already exists (on main)

| Area | Where | State |
|---|---|---|
| Merchant connection table | `20260925090000_razorpay_merchant_connections.sql` | One row per (org, business, provider). Credentials encrypted with AES-256-GCM. RLS read-only for members, and `encrypted_credentials` column grant revoked |
| OAuth connect/refresh/verify/disconnect | `src/lib/razorpay/razorpay-{config,oauth,connection,crypto}.server.ts`, `callback.ts` | Built and unit-tested, but written **without** access to Razorpay docs. Every endpoint comes from env |
| Payment Links client | `src/lib/razorpay/razorpay-payments.server.ts` | Create and fetch status. Bearer token plus `X-Razorpay-Account` header |
| Payment requests | `20260926090000_customer_payments.sql`, `payment-request-service.server.ts` | Idempotent (one active request per booking, plus `idempotency_key`). **`booking_id NOT NULL`** |
| Customer-payment webhook | `routes/api/public/webhooks/razorpay-payments.ts`, `payment-webhook.server.ts` | HMAC verified with **one global secret**. Dedupe on `x-razorpay-event-id`. Tenant resolved only from ids we generated. Amount/currency checks. No regression from CAPTURED |
| Event fan-out | `payment-events.server.ts` plus calendar, WhatsApp and voice consumers | Already wired |
| AI tool | `payment-tools.server.ts` | Gated by `bookingNeedsPayment()` caps (`booking_payment_required` + `payment_request`) |
| UI | `RazorpayCard.tsx`, `app.integrations.tsx` | Connect, reconnect, verify, disconnect. Shows "Not configured" when env is unset |
| Platform billing (ClickAI's own account) | `razorpay.server.ts`, `webhooks/razorpay.ts` | Separate. **Not touched by this work** |

Payment Enforcement (`access.ts`, `telephony-guard`, admin settings) is ClickAI's own platform gate. This work does not touch it.

## 2. Razorpay OAuth: what the docs say (razorpay.com/docs, read 2026-11-30)

- **Eligibility:** you need a Razorpay **Technology Partner** account. You request it through Razorpay support (razorpay.com/partners, integrations@razorpay.com), and it needs partner KYC. The docs don't say whether approval is manual or how long it takes. **ClickAI can't use OAuth until it has partner approval and an Owner has created a Partner Application.**
- Authorize: `https://auth.razorpay.com/authorize?client_id&response_type=code&redirect_uri&scope&state`
- Token: `POST https://auth.razorpay.com/token` with a **JSON body**: `grant_type`, `code`, `redirect_uri` and **`mode` = `test` | `live` (default live)**. Refresh uses `refresh_token`, and **the old refresh token expires immediately**.
- Revoke: `POST https://auth.razorpay.com/revoke` with `token_type_hint`.
- Response: `access_token` (about 90 days), `refresh_token` (180 days), `public_token`, `razorpay_account_id`, `expires_in`.
- Scope: `read_write` is needed to create Payment Links.
- Clients: each app gets a **development** client (test and live, localhost redirects allowed) and a **production** client (live only, HTTPS only).
- API calls: `Authorization: Bearer <access_token>` against `api.razorpay.com/v1`. **No `X-Razorpay-Account` header is documented for OAuth.**
- Webhooks: set up **once per Partner Application** with one partner secret. Payloads carry `account_id`. Subscribe to `account.app.authorization_revoked`.
- No documented endpoint for merchant details. The `razorpay_account_id` from the token response is the identity.

### Gaps between the existing OAuth code and the docs
1. The token call sends a form-urlencoded body. The docs say JSON.
2. No `mode` is sent, so every connection defaults to **live**. There is no test/live column anywhere.
3. It sends `X-Razorpay-Account` with Bearer, which is undocumented and could be rejected.
4. Disconnect doesn't call `/revoke`.
5. `account.app.authorization_revoked` isn't handled.
6. Refresh-token rotation: two refreshes at the same time can each use the old token, and the loser fails with invalid_grant. That wrongly marks the connection REAUTH_REQUIRED.
7. Authorize/token URLs and scope can be hardcoded defaults now. Env overrides can stay.

## 3. API-key fallback (no Razorpay approval needed)

The merchant pastes their own Key ID and Key Secret, using Basic auth. The docs confirm that webhooks for a merchant's own account are set up **in the merchant's dashboard with a secret they choose**. So the fallback needs:
- `auth_type` (`oauth` | `api_key`) and `mode` (`test` | `live`) on the connection. The key secret and webhook secret are stored encrypted with the existing crypto.
- An identity check when connecting: one authenticated read-only call, such as `GET /v1/payment_links?count=1`, proves the keys work and that the mode matches. The docs don't confirm the `rzp_test_`/`rzp_live_` prefixes, so the check is the source of truth, and the prefix is used only as a hint.
- **Per-connection webhook verification:** a route like `/api/public/webhooks/razorpay-payments/{connectionId}`. It verifies with that connection's secret, and the UI shows the merchant the exact URL and events to set up. The current global-secret route stays for OAuth.

## 4. Other gaps found
- **Standalone links:** `payment_requests.booking_id` is NOT NULL, so a dashboard or AI-generated link that isn't tied to a booking can't be stored.
- **Lost retries:** the webhook inserts the dedupe row **before** processing. If processing then throws, Razorpay's retry is answered as `duplicate` and the payment status is never applied. The claim-lease pattern from `20261126090000` fixed this for `webhook_events` but not for `payment_webhook_events`.
- **Razorpay sends SMS/email itself:** `createPaymentLink` sets `notify.sms = Boolean(customerPhone)`, so Razorpay texts the customer on every link. That breaks "no links sent to real customers" in testing, and it bypasses the WhatsApp delivery path. Default it to off.
- No payment-link history page (`app.payments.tsx` exists; check its scope).
- Webhook tenant check: also confirm that the payload's `account_id`, when present, matches the connection's `razorpay_account_id`.
- Test mode allows at most 30 links per business, and UPI links aren't supported in test mode.

## 5. Phased plan

| Phase | Work | Depends on | Needs your approval? |
|---|---|---|---|
| **P0** | Schema migration (local only): `razorpay_connections.auth_type`, `mode`, `encrypted_webhook_secret`; drop the (org, business, provider) unique in favour of (org, business, provider, mode)? (decision below); `payment_requests.mode`, `booking_id` nullable plus `source`; claim/lease columns on `payment_webhook_events`. pg tests in the local Docker cluster | none | **Yes: schema design.** Applying to prod is a separate approval later |
| **P1** | Shared fixes: `notify` off by default, webhook claim-lease retry fix, account_id cross-check, standalone link creation service (amount validation, idempotency key) | P0 | no |
| **P2** | API-key fallback: connect form, identity/mode check, encrypted storage, Basic-auth client path, per-connection webhook route, UI setup instructions | P0, P1 | no |
| **P3** | Dashboard: Integrations → Razorpay card (auth type, mode badge, status/errors), payment-link history and status, manual "create test link" (test mode only) | P2 | no |
| **P4** | OAuth corrections: JSON token body, `mode`, drop the account header, revoke on disconnect, `authorization_revoked` webhook, single-flight refresh, documented default URLs | P0 | no code approval. **Live use blocked on Razorpay Technology Partner approval** |
| **P5** | Agent and WhatsApp hooks: expose `createPaymentLink` for the AI tool layer and return `short_url` for a later WhatsApp send. **No sending wired up** | P1 | no |
| **Checkpoint** | Full test suite and lint. Manual test-mode run against **your own** Razorpay test keys, only if you supply them locally | all | **Yes: test keys** |

OAuth (P4) and the fallback/shared work (P0–P3, P5) are independent apart from the P0 schema.

## 6. Decisions and blockers

1. **Schema (blocking P0):** OK to add the columns above locally, and to make `booking_id` nullable? Should one business be allowed **one test and one live** connection at once (unique by mode), or one connection whose mode switches?
2. **Razorpay Technology Partner application:** your call to submit. Until then, OAuth stays "Not configured" everywhere.
3. **Test credentials:** for a sandbox check I'd need Razorpay **test-mode** keys put in a local `.dev.vars` by you. Never live keys.
4. **Prod:** nothing applied or deployed. The migration, env (`RAZORPAY_CREDENTIAL_ENCRYPTION_KEY` etc.) and deploy each need your explicit approval later.
