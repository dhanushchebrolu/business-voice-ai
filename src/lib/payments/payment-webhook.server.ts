/**
 * Razorpay customer-payment webhook processing (Phase 4). Server-side
 * verification here is the ONLY thing that may ever transition
 * payment_requests.status to CAPTURED/FAILED/EXPIRED/CANCELLED — nothing
 * else in this codebase writes those values. Deliberately a SEPARATE
 * stream from ClickAI's own platform-billing webhook
 * (src/routes/api/public/webhooks/razorpay.ts): its own idempotency
 * ledger (payment_webhook_events, not webhook_events), its own signing
 * secret (RAZORPAY_CUSTOMER_PAYMENTS_WEBHOOK_SECRET), never touching
 * payment_orders/payments/invoices.
 *
 * Tenant identity is NEVER trusted from the webhook payload. Every
 * payment_requests row is resolved by matching an identifier THIS
 * codebase itself generated at payment-request-creation time
 * (provider_payment_link_id, then provider_order_id, then
 * provider_payment_id) against the payload — never by any organization_id
 * /business_id claim inside the payload itself.
 *
 * Payload shape caveat: this session has no network egress to
 * razorpay.com and could not independently verify Razorpay's exact
 * Payment Link webhook event names/payload field names against live
 * documentation (same constraint as razorpay-payments.server.ts and
 * razorpay-config.server.ts). Rather than branch primarily on the
 * `event` name string (the least-verified part), this module resolves
 * the payment_requests row by matching whatever identifier fields are
 * present (multi-field defensive read, same pattern as readAccountId()
 * in razorpay-oauth.server.ts), and determines the resulting status from
 * the entity's own `status` field via the already-tested
 * mapProviderPaymentLinkStatus(). THIS MUST BE VERIFIED AGAINST LIVE
 * RAZORPAY DOCUMENTATION BEFORE PRODUCTION USE.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { mapProviderPaymentLinkStatus } from "../razorpay/razorpay-payments.server.ts";
import { markRazorpayAuthorizationRevoked } from "../razorpay/razorpay-connection.server.ts";
import {
  recordPaymentDomainEvent,
  dispatchPaymentDomainEvent,
  type DispatchConsumers,
  type PaymentDomainEventRow,
} from "./payment-events.server.ts";

type Client = SupabaseClient<Database>;

export function getCustomerPaymentsWebhookSecret(): string | null {
  return process.env["RAZORPAY_CUSTOMER_PAYMENTS_WEBHOOK_SECRET"] ?? null;
}

interface ParsedEntity {
  /** The merchant account the event is about (top-level `account_id`), when Razorpay sends one. */
  accountId: string | undefined;
  paymentLinkId: string | undefined;
  orderId: string | undefined;
  paymentId: string | undefined;
  rawStatus: string | undefined;
  amountPaid: number | undefined;
  currency: string | undefined;
}

function readStr(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  const v = obj?.[key];
  return typeof v === "string" ? v : undefined;
}
function readNum(obj: Record<string, unknown> | undefined, key: string): number | undefined {
  const v = obj?.[key];
  return typeof v === "number" ? v : undefined;
}

function parseWebhookPayload(raw: string): { eventName: string | undefined; entity: ParsedEntity } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PaymentWebhookError("Invalid JSON payload.", 400);
  }
  const body = (parsed ?? {}) as Record<string, unknown>;
  const eventName = typeof body["event"] === "string" ? (body["event"] as string) : undefined;
  const payload = (body["payload"] ?? {}) as Record<string, unknown>;

  const linkEntity = (payload["payment_link"] as { entity?: Record<string, unknown> } | undefined)
    ?.entity;
  const paymentEntity = (payload["payment"] as { entity?: Record<string, unknown> } | undefined)
    ?.entity;
  const orderEntity = (payload["order"] as { entity?: Record<string, unknown> } | undefined)
    ?.entity;

  return {
    eventName,
    entity: {
      accountId:
        typeof body["account_id"] === "string" ? (body["account_id"] as string) : undefined,
      // A `payment.failed`/`payment.captured` event on a payment made
      // through a Payment Link commonly carries the link's own id on the
      // payment entity itself (field name unverified live — see the
      // module doc comment — read defensively rather than assumed).
      paymentLinkId: readStr(linkEntity, "id") ?? readStr(paymentEntity, "payment_link_id"),
      orderId: readStr(orderEntity, "id") ?? readStr(paymentEntity, "order_id"),
      paymentId: readStr(paymentEntity, "id"),
      rawStatus: readStr(linkEntity, "status") ?? readStr(paymentEntity, "status"),
      amountPaid: readNum(linkEntity, "amount_paid") ?? readNum(paymentEntity, "amount"),
      currency: readStr(linkEntity, "currency") ?? readStr(paymentEntity, "currency"),
    },
  };
}

export class PaymentWebhookError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

type PaymentRequestRow = Database["public"]["Tables"]["payment_requests"]["Row"];

/** Resolves a payment_requests row ONLY by an identifier we ourselves generated — never by anything else in the payload. Tries each identifier in turn, stopping at the first match. */
async function resolvePaymentRequest(
  supabaseAdmin: Client,
  entity: ParsedEntity,
  connectionId: string | undefined,
): Promise<PaymentRequestRow | null> {
  const lookups: {
    column: "provider_payment_link_id" | "provider_order_id" | "provider_payment_id";
    value: string | undefined;
  }[] = [
    { column: "provider_payment_link_id", value: entity.paymentLinkId },
    { column: "provider_order_id", value: entity.orderId },
    { column: "provider_payment_id", value: entity.paymentId },
  ];
  for (const { column, value } of lookups) {
    if (!value) continue;
    let query = supabaseAdmin.from("payment_requests").select("*").eq(column, value);
    // A per-connection webhook only ever reaches that connection's own requests.
    if (connectionId) query = query.eq("razorpay_connection_id", connectionId);
    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    if (data) return data;
  }
  return null;
}

async function markWebhookEvent(
  supabaseAdmin: Client,
  provider: string,
  eventId: string,
  fields: {
    paymentRequestId?: string | undefined;
    eventType?: string | undefined;
    error?: string | undefined;
    /** Drop the stored payload (customer data of a payment that is not ClickAI's). */
    dropPayload?: boolean | undefined;
  },
): Promise<void> {
  await supabaseAdmin
    .from("payment_webhook_events")
    .update({
      processed_at: new Date().toISOString(),
      ...(fields.paymentRequestId ? { payment_request_id: fields.paymentRequestId } : {}),
      ...(fields.eventType ? { event_type: fields.eventType } : {}),
      ...(fields.error ? { error: fields.error } : {}),
      ...(fields.dropPayload ? { payload: {} } : {}),
    })
    .eq("provider", provider)
    .eq("event_id", eventId);
}

/** How long a claimed delivery may run before Razorpay's next retry may take it over. */
const WEBHOOK_LEASE_SECONDS = 60;

export type WebhookOutcome =
  | "duplicate"
  | "authorization_revoked"
  | "in_progress"
  | "account_mismatch"
  | "no_matching_request"
  | "amount_mismatch"
  | "currency_mismatch"
  | "captured"
  | "already_captured"
  | "failed"
  | "expired"
  | "ignored";

export interface ProcessWebhookResult {
  outcome: WebhookOutcome;
  domainEvent?: PaymentDomainEventRow;
}

/**
 * Processes one already-signature-verified Razorpay customer-payment
 * webhook delivery. Idempotent: a duplicate event_id (from Razorpay's own
 * at-least-once delivery, or a retried delivery) is detected before any
 * business logic runs and short-circuits safely.
 */
export async function processRazorpayPaymentWebhook(
  supabaseAdmin: Client,
  input: {
    rawBody: string;
    eventId: string;
    /** Set by the per-connection (API-key) route: only this connection's requests may be touched. */
    connectionId?: string | undefined;
  },
  consumers: DispatchConsumers,
  fetchImpl: typeof fetch = fetch,
): Promise<ProcessWebhookResult> {
  // Per-connection deliveries get their own ledger namespace, so one
  // merchant's events can never collide with (or pre-empt) another's.
  const provider = input.connectionId
    ? `razorpay_customer_payment:${input.connectionId}`
    : "razorpay_customer_payment";
  let parsedForStorage: unknown;
  try {
    parsedForStorage = JSON.parse(input.rawBody);
  } catch {
    throw new PaymentWebhookError("Invalid JSON payload.", 400);
  }

  // Idempotency: the unique (provider, event_id) index rejects replays —
  // inserted BEFORE any business logic runs, exactly matching the
  // platform-billing webhook's own battle-tested pattern.
  const { error: dedupeError } = await supabaseAdmin.from("payment_webhook_events").insert({
    provider,
    event_id: input.eventId,
    payload: parsedForStorage as Json,
  });
  if (dedupeError) {
    if (dedupeError.code !== "23505") throw dedupeError;
    // Seen before. Process it again only if the earlier attempt failed or
    // died (Razorpay is retrying because we never answered 2xx).
    const { data: claim, error: claimError } = await supabaseAdmin.rpc(
      "reclaim_payment_webhook_event",
      { _provider: provider, _event_id: input.eventId, _lease_seconds: WEBHOOK_LEASE_SECONDS },
    );
    if (claimError) throw claimError;
    if (claim === "in_progress") return { outcome: "in_progress" };
    if (claim !== "claimed") return { outcome: "duplicate" };
  }

  try {
    return await applyWebhook(supabaseAdmin, provider, input, consumers, fetchImpl);
  } catch (err) {
    // Leave the event open with its error so Razorpay's retry reclaims it.
    await supabaseAdmin
      .from("payment_webhook_events")
      .update({
        processed_at: null,
        // Database errors arrive as plain { message } objects, not Error instances.
        error: (err as { message?: unknown } | null)?.message?.toString() || "Processing failed.",
      })
      .eq("provider", provider)
      .eq("event_id", input.eventId);
    throw err;
  }
}

async function applyWebhook(
  supabaseAdmin: Client,
  provider: string,
  input: { rawBody: string; eventId: string; connectionId?: string | undefined },
  consumers: DispatchConsumers,
  fetchImpl: typeof fetch,
): Promise<ProcessWebhookResult> {
  const { eventName, entity } = parseWebhookPayload(input.rawBody);

  // The merchant revoked ClickAI's OAuth access in Razorpay. Only the shared
  // (partner) route can receive this: it is signed with the partner secret.
  if (eventName === "account.app.authorization_revoked") {
    if (input.connectionId || !entity.accountId) {
      await markWebhookEvent(supabaseAdmin, provider, input.eventId, {
        eventType: eventName,
        error: "Authorization-revoked event without an account, or on a merchant route.",
      });
      return { outcome: "ignored" };
    }
    await markRazorpayAuthorizationRevoked(supabaseAdmin, entity.accountId);
    await markWebhookEvent(supabaseAdmin, provider, input.eventId, { eventType: eventName });
    return { outcome: "authorization_revoked" };
  }

  const paymentRequest = await resolvePaymentRequest(supabaseAdmin, entity, input.connectionId);
  if (!paymentRequest) {
    // A merchant's webhook also reports payments ClickAI did not create
    // (their own links, their own customers): keep none of that data.
    await markWebhookEvent(supabaseAdmin, provider, input.eventId, {
      eventType: eventName,
      error: "No matching payment_requests row for any identifier in this payload.",
      dropPayload: true,
    });
    return { outcome: "no_matching_request" };
  }

  // On the shared (OAuth partner) route, an event naming a merchant account
  // must be about the account this request's connection belongs to.
  if (!input.connectionId && entity.accountId) {
    const { data: connection, error: connectionError } = await supabaseAdmin
      .from("razorpay_connections")
      .select("razorpay_account_id")
      .eq("id", paymentRequest.razorpay_connection_id)
      .maybeSingle();
    if (connectionError) throw connectionError;
    if (connection?.razorpay_account_id !== entity.accountId) {
      await markWebhookEvent(supabaseAdmin, provider, input.eventId, {
        eventType: eventName,
        error: "Event account does not match the payment request's Razorpay account.",
      });
      return { outcome: "account_mismatch" };
    }
  }

  await markWebhookEvent(supabaseAdmin, provider, input.eventId, {
    paymentRequestId: paymentRequest.id,
    eventType: eventName,
  });
  // Standalone links (no booking) have no downstream booking consumers:
  // their status still updates below, but no domain event is recorded.
  const bookingId = paymentRequest.booking_id;

  // A captured payment is never regressed by any later event on this
  // request, regardless of what that later event claims.
  if (paymentRequest.status === "CAPTURED") {
    return { outcome: "already_captured" };
  }

  // A FAILED payment ATTEMPT against a still-open Payment Link does not
  // close the link — Razorpay's Payment Link product stays payable
  // (created/partially_paid) until it is explicitly paid in full, or it
  // expires, or it is cancelled; the customer can simply retry paying the
  // same link after one failed attempt. So this is notification-only:
  // emit PAYMENT_FAILED for a "that attempt didn't go through, want to
  // try again?" message, but deliberately leave payment_requests.status
  // untouched (still CREATED/PENDING, still payable) rather than treating
  // a single failed attempt as terminating the whole request.
  if (entity.rawStatus === "failed") {
    if (!bookingId) return { outcome: "failed" };
    const domainEvent = await recordPaymentDomainEvent(supabaseAdmin, {
      eventType: "PAYMENT_FAILED",
      organizationId: paymentRequest.organization_id,
      businessId: paymentRequest.business_id,
      paymentRequestId: paymentRequest.id,
      bookingId,
      payload: { rawStatus: entity.rawStatus },
    });
    await dispatchPaymentDomainEvent(supabaseAdmin, domainEvent, consumers, fetchImpl);
    return { outcome: "failed", domainEvent };
  }

  const mappedStatus = entity.rawStatus
    ? mapProviderPaymentLinkStatus(entity.rawStatus)
    : undefined;
  if (!mappedStatus || mappedStatus === "PENDING" || mappedStatus === "CREATED") {
    return { outcome: "ignored" };
  }

  if (mappedStatus === "CAPTURED") {
    if (
      entity.amountPaid !== undefined &&
      entity.amountPaid !== paymentRequest.amount_minor_units
    ) {
      await markWebhookEvent(supabaseAdmin, provider, input.eventId, {
        error: `Amount mismatch: payload reported ${entity.amountPaid}, expected ${paymentRequest.amount_minor_units}. Payment NOT captured.`,
      });
      return { outcome: "amount_mismatch" };
    }
    if (entity.currency !== undefined && entity.currency !== paymentRequest.currency) {
      await markWebhookEvent(supabaseAdmin, provider, input.eventId, {
        error: `Currency mismatch: payload reported ${entity.currency}, expected ${paymentRequest.currency}. Payment NOT captured.`,
      });
      return { outcome: "currency_mismatch" };
    }

    // Conditional on the request still being open (CREATED/PENDING)
    // rather than an unconditional update, for two reasons:
    //   1. Razorpay fires more than one webhook event per underlying
    //      transaction (e.g. payment_link.paid and payment.captured/
    //      order.paid each carry their own event_id, so the outer
    //      payment_webhook_events dedupe does not catch them as literal
    //      duplicates), and two such deliveries for the same capture can
    //      be processed concurrently — both reading this row as still
    //      PENDING before either write commits. This guard makes only the
    //      first writer actually apply the CAPTURED transition; the loser
    //      below is treated as already_captured, so a PaymentCaptured
    //      domain event (and the calendar/WhatsApp/voice dispatch it
    //      triggers) is never recorded twice for one payment.
    //   2. A request already closed as EXPIRED or CANCELLED (the booking
    //      it belongs to was swept by the expiration cron, or cancelled —
    //      see 20261010140000_reschedule_payment_pending_guard_and_cancel_
    //      closes_payment.sql) must never be resurrected into CAPTURED by
    //      a late-arriving capture notification for the same request —
    //      matches the EXPIRED/CANCELLED branch below's own
    //      `.in("status", ["CREATED", "PENDING"])` guard exactly, instead
    //      of the narrower `<> CAPTURED` this used before, which let
    //      exactly this through.
    const { data: capturedRow, error: captureError } = await supabaseAdmin
      .from("payment_requests")
      .update({
        status: "CAPTURED",
        provider_payment_id: entity.paymentId ?? paymentRequest.provider_payment_id,
        captured_at: new Date().toISOString(),
      })
      .eq("id", paymentRequest.id)
      .in("status", ["CREATED", "PENDING"])
      .select("id")
      .maybeSingle();
    if (captureError) throw captureError;
    if (!capturedRow) {
      // Lost the race to a concurrent webhook delivery for the same
      // capture, OR the request was already closed as EXPIRED/CANCELLED
      // (booking swept or cancelled) before this capture arrived — either
      // way, this delivery must not apply. bookingStillHeld below still
      // distinguishes the two for the domain-event payload/outcome.
      await markWebhookEvent(supabaseAdmin, provider, input.eventId, {
        error:
          "Payment was not captured: the request is no longer open (already captured, or closed as expired/cancelled).",
      });
      return { outcome: "already_captured" };
    }

    if (!bookingId) return { outcome: "captured" };
    const { data: booking, error: bookingError } = await supabaseAdmin
      .from("bookings")
      .select("id, status")
      .eq("id", bookingId)
      .maybeSingle();
    if (bookingError) throw bookingError;
    const bookingStillHeld = booking?.status === "PENDING_PAYMENT";

    const domainEvent = await recordPaymentDomainEvent(supabaseAdmin, {
      eventType: bookingStillHeld ? "PAYMENT_CAPTURED" : "PAYMENT_CAPTURED_AFTER_EXPIRY",
      organizationId: paymentRequest.organization_id,
      businessId: paymentRequest.business_id,
      paymentRequestId: paymentRequest.id,
      bookingId,
      payload: { rawStatus: entity.rawStatus, amountPaid: entity.amountPaid ?? null },
    });
    await dispatchPaymentDomainEvent(supabaseAdmin, domainEvent, consumers, fetchImpl);
    return { outcome: "captured", domainEvent };
  }

  // EXPIRED / CANCELLED — the link itself is now closed, unlike a single
  // failed attempt above. No payment_domain_events value exists for
  // CANCELLED specifically; it's recorded as PAYMENT_EXPIRED (the
  // meaningful distinction for downstream consumers is "no money moved,
  // this attempt is over", not why it ended).
  //
  // Same conditional-update race guard as the CAPTURED branch above (e.g.
  // Razorpay sending both payment_link.expired and payment_link.cancelled,
  // or a redelivery with a different event_id, for the same closed link):
  // only the first delivery to reach a still-CREATED/PENDING row actually
  // applies the transition and records/dispatches the domain event; a
  // second, concurrently-processed delivery for the same closure is a
  // no-op rather than a duplicate WhatsApp/voice notification.
  const { data: closedRow, error: updateError } = await supabaseAdmin
    .from("payment_requests")
    .update({ status: mappedStatus })
    .eq("id", paymentRequest.id)
    .in("status", ["CREATED", "PENDING"])
    .select("id")
    .maybeSingle();
  if (updateError) throw updateError;
  if (!closedRow) {
    return { outcome: "ignored" };
  }
  if (!bookingId) return { outcome: "expired" };

  const domainEvent = await recordPaymentDomainEvent(supabaseAdmin, {
    eventType: "PAYMENT_EXPIRED",
    organizationId: paymentRequest.organization_id,
    businessId: paymentRequest.business_id,
    paymentRequestId: paymentRequest.id,
    bookingId,
    payload: { rawStatus: entity.rawStatus },
  });
  await dispatchPaymentDomainEvent(supabaseAdmin, domainEvent, consumers, fetchImpl);
  return { outcome: "expired", domainEvent };
}
