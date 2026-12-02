/**
 * Razorpay customer-payment webhook processing (Phase 4). Money is only
 * ever recorded as captured through applyVerifiedCapture (below), on
 * evidence from Razorpay itself: a signature-verified webhook, or the
 * expiry job's authenticated read of the link (payment-expiration.server.ts),
 * with amount and currency checked either way. The expiry job and booking
 * cancellation close requests (EXPIRED/CANCELLED). Deliberately a SEPARATE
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
  /** Refund events only: the refund itself, and the payment's running refund totals. */
  refundId: string | undefined;
  refundStatus: string | undefined;
  amountRefunded: number | undefined;
  paymentRefundStatus: string | undefined;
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
  const refundEntity = (payload["refund"] as { entity?: Record<string, unknown> } | undefined)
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
      orderId:
        readStr(orderEntity, "id") ??
        readStr(linkEntity, "order_id") ??
        readStr(paymentEntity, "order_id"),
      paymentId: readStr(paymentEntity, "id") ?? readStr(refundEntity, "payment_id"),
      rawStatus: readStr(linkEntity, "status") ?? readStr(paymentEntity, "status"),
      amountPaid: readNum(linkEntity, "amount_paid") ?? readNum(paymentEntity, "amount"),
      currency: readStr(linkEntity, "currency") ?? readStr(paymentEntity, "currency"),
      refundId: readStr(refundEntity, "id"),
      refundStatus: readStr(refundEntity, "status"),
      amountRefunded: readNum(paymentEntity, "amount_refunded"),
      paymentRefundStatus: readStr(paymentEntity, "refund_status"),
    },
  };
}

/** Entity fields worth keeping for audit: identifiers, statuses and amounts. */
const STORED_ENTITY_FIELDS = [
  "id",
  "entity",
  "status",
  "amount",
  "amount_paid",
  "amount_refunded",
  "refund_status",
  "currency",
  "order_id",
  "payment_id",
  "payment_link_id",
  "reference_id",
  "error_code",
  "error_reason",
  "created_at",
] as const;

/**
 * What the webhook ledger stores: event name, ids, statuses and amounts only.
 * Razorpay payloads also carry the payer's email, phone, VPA, card details and
 * notes; processing reads the signed raw body, so none of that is ever kept.
 */
export function minimizeWebhookPayload(parsed: unknown): Json {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const body = parsed as Record<string, unknown>;
  const out: Record<string, Json> = {};
  for (const key of ["event", "account_id", "created_at"] as const) {
    const v = body[key];
    if (typeof v === "string" || typeof v === "number") out[key] = v;
  }
  const payload = body["payload"];
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const kept: Record<string, Json> = {};
    for (const [name, wrapper] of Object.entries(payload as Record<string, unknown>)) {
      const entity = (wrapper as { entity?: unknown } | null)?.entity;
      if (!entity || typeof entity !== "object" || Array.isArray(entity)) continue;
      const fields: Record<string, Json> = {};
      for (const f of STORED_ENTITY_FIELDS) {
        const v = (entity as Record<string, unknown>)[f];
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") fields[f] = v;
      }
      kept[name] = { entity: fields };
    }
    out["payload"] = kept;
  }
  return out;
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
      // Every error written here is a final answer for this event. Anything
      // else is only finished once processRazorpayPaymentWebhook says so.
      ...(fields.error ? { processed_at: new Date().toISOString() } : {}),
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
  | "captured_after_close"
  | "already_captured"
  | "failed"
  | "expired"
  | "refund_recorded"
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
    payload: minimizeWebhookPayload(parsedForStorage),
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
    const result = await applyWebhook(supabaseAdmin, provider, input, consumers, fetchImpl);
    // Marked processed only now: a worker that dies mid-way leaves the event
    // unprocessed, so Razorpay's retry reclaims it once the lease runs out.
    const { error: doneError } = await supabaseAdmin
      .from("payment_webhook_events")
      .update({ processed_at: new Date().toISOString() })
      .eq("provider", provider)
      .eq("event_id", input.eventId);
    if (doneError) throw doneError;
    return result;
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

  // Refunds never change the request's status (and never capture it: a
  // refund payload's payment is "captured"/"refunded"). They are recorded
  // for the merchant to see. Checked before anything else for that reason.
  if (eventName?.startsWith("refund.")) {
    return recordRefund(supabaseAdmin, paymentRequest, eventName, entity, (error) =>
      markWebhookEvent(supabaseAdmin, provider, input.eventId, { error }),
    );
  }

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
    return applyVerifiedCapture(
      supabaseAdmin,
      paymentRequest,
      {
        rawStatus: entity.rawStatus ?? "paid",
        amountPaid: entity.amountPaid,
        currency: entity.currency,
        paymentId: entity.paymentId,
        orderId: entity.orderId,
      },
      consumers,
      fetchImpl,
      (error) => markWebhookEvent(supabaseAdmin, provider, input.eventId, { error }),
    );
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

function formatMinor(amount: number, currency: string): string {
  return `${currency} ${(amount / 100).toFixed(2)}`;
}

/**
 * Records a refund.* event on the request: metadata.refund (running total,
 * last refund) and a note the Payments page shows. Status is unchanged. The
 * refunded total only grows, so out-of-order deliveries never shrink it.
 */
async function recordRefund(
  supabaseAdmin: Client,
  paymentRequest: PaymentRequestRow,
  eventName: string,
  entity: ParsedEntity,
  reject: (error: string) => Promise<void>,
): Promise<ProcessWebhookResult> {
  if (entity.currency && entity.currency !== paymentRequest.currency) {
    await reject(
      `Refund currency ${entity.currency} does not match ${paymentRequest.currency}; not recorded.`,
    );
    return { outcome: "currency_mismatch" };
  }
  const metadata =
    paymentRequest.metadata && typeof paymentRequest.metadata === "object"
      ? (paymentRequest.metadata as Record<string, Json>)
      : {};
  const previous = (metadata["refund"] ?? {}) as Record<string, Json>;
  const previousTotal =
    typeof previous["amount_refunded_minor_units"] === "number"
      ? previous["amount_refunded_minor_units"]
      : 0;
  const total = Math.max(previousTotal, entity.amountRefunded ?? 0);
  const full = total >= paymentRequest.amount_minor_units;

  let note: string | null = paymentRequest.last_error;
  if (total > 0) {
    note = `Refunded ${formatMinor(total, paymentRequest.currency)} of ${formatMinor(paymentRequest.amount_minor_units, paymentRequest.currency)} in Razorpay (${full ? "full" : "partial"} refund).`;
  } else if (eventName === "refund.failed") {
    note = "A refund failed in Razorpay. Check the payment in the Razorpay dashboard.";
  }

  const { error } = await supabaseAdmin
    .from("payment_requests")
    .update({
      last_error: note,
      metadata: {
        ...metadata,
        refund: {
          amount_refunded_minor_units: total,
          refund_status: total > 0 ? (full ? "full" : "partial") : null,
          last_refund_id: entity.refundId ?? null,
          last_refund_status: entity.refundStatus ?? null,
          last_event: eventName,
          updated_at: new Date().toISOString(),
        },
      },
    })
    .eq("id", paymentRequest.id);
  if (error) throw error;
  return { outcome: "refund_recorded" };
}

/** What Razorpay itself reported about a paid link: from a signed webhook, or an authenticated API read. */
export interface CaptureEvidence {
  rawStatus: string;
  amountPaid: number | undefined;
  currency: string | undefined;
  paymentId: string | undefined;
  orderId: string | undefined;
}

export const LATE_CAPTURE_NOTE =
  "Paid after this payment was closed (booking hold expired or booking cancelled). The booking was not confirmed: review it and refund the customer in Razorpay if needed.";

/**
 * The one way a payment request records money as captured, shared by the
 * webhook and the expiry job's reconciliation. Fails closed: without an
 * amount and currency from Razorpay that match the request exactly, nothing
 * is captured. Exactly one caller wins each transition (conditional
 * updates), so concurrent deliveries and the expiry job never double-record.
 *
 * - Open request (CREATED/PENDING): becomes CAPTURED; PAYMENT_CAPTURED (or
 *   PAYMENT_CAPTURED_AFTER_EXPIRY if the booking already left its hold).
 * - Closed request (EXPIRED/CANCELLED, never captured before): money moved
 *   anyway. The status stays closed, so the booking is never confirmed, but
 *   the payment id, order id and capture time are stored, the request is
 *   flagged for review in last_error and metadata.late_capture, and
 *   PAYMENT_CAPTURED_AFTER_EXPIRY is emitted. Nothing is refunded here.
 */
export async function applyVerifiedCapture(
  supabaseAdmin: Client,
  paymentRequest: PaymentRequestRow,
  evidence: CaptureEvidence,
  consumers: DispatchConsumers,
  fetchImpl: typeof fetch,
  reject: (error: string) => Promise<void>,
): Promise<ProcessWebhookResult> {
  if (evidence.amountPaid !== paymentRequest.amount_minor_units) {
    await reject(
      `Amount not verified: Razorpay reported ${evidence.amountPaid ?? "no amount"}, expected ${paymentRequest.amount_minor_units}. Payment NOT captured.`,
    );
    return { outcome: "amount_mismatch" };
  }
  if (evidence.currency !== paymentRequest.currency) {
    await reject(
      `Currency not verified: Razorpay reported ${evidence.currency ?? "no currency"}, expected ${paymentRequest.currency}. Payment NOT captured.`,
    );
    return { outcome: "currency_mismatch" };
  }

  const capturedAt = new Date().toISOString();
  const providerIds = {
    provider_payment_id: evidence.paymentId ?? paymentRequest.provider_payment_id,
    provider_order_id: paymentRequest.provider_order_id ?? evidence.orderId ?? null,
  };
  const { data: capturedRow, error: captureError } = await supabaseAdmin
    .from("payment_requests")
    .update({ status: "CAPTURED", ...providerIds, captured_at: capturedAt })
    .eq("id", paymentRequest.id)
    .in("status", ["CREATED", "PENDING"])
    .select("id")
    .maybeSingle();
  if (captureError) throw captureError;

  const bookingId = paymentRequest.booking_id;

  if (!capturedRow) {
    // Not open. If it was closed (expired/cancelled) and never captured,
    // the customer paid a link ClickAI had already given up on: record it.
    const metadata =
      paymentRequest.metadata && typeof paymentRequest.metadata === "object"
        ? (paymentRequest.metadata as Record<string, Json>)
        : {};
    const { data: lateRow, error: lateError } = await supabaseAdmin
      .from("payment_requests")
      .update({
        ...providerIds,
        captured_at: capturedAt,
        last_error: LATE_CAPTURE_NOTE,
        metadata: {
          ...metadata,
          late_capture: {
            needs_review: true,
            closed_status: paymentRequest.status,
            amount_minor_units: evidence.amountPaid,
            currency: evidence.currency,
            provider_payment_id: evidence.paymentId ?? null,
            captured_at: capturedAt,
          },
        },
      })
      .eq("id", paymentRequest.id)
      .in("status", ["EXPIRED", "CANCELLED"])
      .is("captured_at", null)
      .select("id")
      .maybeSingle();
    if (lateError) throw lateError;
    if (!lateRow) {
      await reject(
        "Payment was not captured again: the request was already captured, or its late capture was already recorded.",
      );
      return { outcome: "already_captured" };
    }
    if (!bookingId) return { outcome: "captured_after_close" };
    const domainEvent = await recordPaymentDomainEvent(supabaseAdmin, {
      eventType: "PAYMENT_CAPTURED_AFTER_EXPIRY",
      organizationId: paymentRequest.organization_id,
      businessId: paymentRequest.business_id,
      paymentRequestId: paymentRequest.id,
      bookingId,
      payload: {
        rawStatus: evidence.rawStatus,
        amountPaid: evidence.amountPaid ?? null,
        closedStatus: paymentRequest.status,
        needsReview: true,
      },
    });
    await dispatchPaymentDomainEvent(supabaseAdmin, domainEvent, consumers, fetchImpl);
    return { outcome: "captured_after_close", domainEvent };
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
    payload: { rawStatus: evidence.rawStatus, amountPaid: evidence.amountPaid ?? null },
  });
  await dispatchPaymentDomainEvent(supabaseAdmin, domainEvent, consumers, fetchImpl);
  return { outcome: "captured", domainEvent };
}
