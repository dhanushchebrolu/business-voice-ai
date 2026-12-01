/**
 * Payment/booking-hold expiration sweep — the bounded-wait side of the
 * payment-hold flow. A PENDING_PAYMENT booking's hold_expires_at is set
 * at creation time (create_booking_payment_hold, DEFAULT_HOLD_DURATION_
 * MINUTES); nothing automatically releases it once that time passes
 * except this sweep, run periodically via the cron-authenticated route
 * (src/routes/api/public/cron/expire-payments.ts).
 *
 * Before expiring a booking whose hold has passed, the sweep asks Razorpay
 * about each of the booking's still-open payment links (reconciliation, so a
 * lost webhook never makes a paid booking expire):
 *   - paid: captured through applyVerifiedCapture (the webhook's own
 *     verified path, amount and currency checked); the booking is left to
 *     the capture's consumers to confirm.
 *   - still payable: the link is cancelled at Razorpay first, so it can no
 *     longer be paid, then the booking and request expire here. If Razorpay
 *     refuses the cancel, the link is read again (it may have just been
 *     paid); if it still reads unpaid, the request expires anyway and any
 *     later payment is caught by the webhook as a flagged late capture.
 *   - already expired/cancelled at Razorpay: expire here.
 *   - Razorpay unreachable, credentials unusable, or an unexpected answer:
 *     the booking is SKIPPED this run (never treated as unpaid) and the
 *     reason is recorded on the request; a later run retries.
 * A booking that already has a CAPTURED request is never expired: the
 * capture's calendar consumer owns confirming it.
 *
 * RACE SAFETY:
 *   - The booking's own transition is a single conditional UPDATE
 *     (`.eq("status", "PENDING_PAYMENT")`), so a booking confirmed in the
 *     meantime is never clobbered.
 *   - The payment_requests transition is conditional
 *     (`.in("status", ["CREATED", "PENDING"])`); a request a webhook
 *     captured in the meantime is left untouched.
 *   - A PAYMENT_EXPIRED domain event is only recorded for rows this sweep's
 *     own UPDATE affected.
 *   - A payment that lands after the request expired is recorded by the
 *     webhook as a late capture (applyVerifiedCapture): payment id and time
 *     stored, flagged for review, PAYMENT_CAPTURED_AFTER_EXPIRY emitted, the
 *     booking never re-confirmed.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  recordPaymentDomainEvent,
  dispatchPaymentDomainEvent,
  type DispatchConsumers,
} from "./payment-events.server.ts";
import { RazorpayPaymentProvider } from "./razorpay-payment-provider.server.ts";
import type { PaymentRequestStatusResult } from "./payment-provider.ts";
import { applyVerifiedCapture } from "./payment-webhook.server.ts";

type Client = SupabaseClient<Database>;
type PaymentRequestRow = Database["public"]["Tables"]["payment_requests"]["Row"];

export interface ExpirePendingPaymentsResult {
  candidatesFound: number;
  bookingsExpired: number;
  paymentRequestsExpired: number;
  domainEventsDispatched: number;
  /** Razorpay said paid: captured through the verified path instead of expiring. */
  reconciledPaid: number;
  /** Links cancelled at Razorpay before expiring. */
  linksCancelled: number;
  /** Bookings left held this run because Razorpay's answer could not be trusted or obtained. */
  skippedUnverified: number;
  /** Bookings left alone because a request is already CAPTURED. */
  skippedCaptured: number;
}

function providerFor(supabaseAdmin: Client, pr: PaymentRequestRow, fetchImpl: typeof fetch) {
  return new RazorpayPaymentProvider(
    {
      supabaseAdmin,
      organizationId: pr.organization_id,
      businessId: pr.business_id,
      connectionId: pr.razorpay_connection_id,
      mode: pr.mode as "test" | "live",
      fetchImpl,
    },
    "CONNECTED",
  );
}

async function noteOnRequest(supabaseAdmin: Client, id: string, message: string) {
  await supabaseAdmin.from("payment_requests").update({ last_error: message }).eq("id", id);
}

type Reconciled = "paid" | "closed" | "unpaid" | "unverified";

/**
 * Asks Razorpay about one open request and acts on a paid answer. Returns
 * "unverified" for anything that is not a clear answer from Razorpay.
 */
async function reconcileRequest(
  supabaseAdmin: Client,
  pr: PaymentRequestRow,
  consumers: DispatchConsumers,
  fetchImpl: typeof fetch,
  result: ExpirePendingPaymentsResult,
): Promise<Reconciled> {
  const linkId = pr.provider_payment_link_id;
  if (!linkId) return "unpaid"; // never reached Razorpay: nothing can have been paid
  const provider = providerFor(supabaseAdmin, pr, fetchImpl);

  const read = async (): Promise<PaymentRequestStatusResult | null> => {
    try {
      return await provider.getPaymentRequestStatus(linkId);
    } catch (err) {
      await noteOnRequest(
        supabaseAdmin,
        pr.id,
        `Not expired yet: could not confirm with Razorpay (${(err as Error).message}).`,
      );
      return null;
    }
  };
  const onPaid = async (live: PaymentRequestStatusResult): Promise<Reconciled> => {
    const outcome = await applyVerifiedCapture(
      supabaseAdmin,
      pr,
      {
        rawStatus: live.rawStatus,
        amountPaid: live.amountPaidMinorUnits,
        currency: live.currency,
        paymentId: live.providerPaymentId,
        orderId: live.providerOrderId,
      },
      consumers,
      fetchImpl,
      (error) => noteOnRequest(supabaseAdmin, pr.id, error),
    );
    if (outcome.outcome === "captured" || outcome.outcome === "captured_after_close") {
      result.reconciledPaid++;
      return "paid";
    }
    // Paid at Razorpay but not verifiably ours (amount/currency mismatch):
    // never expire it silently; leave it for review.
    return outcome.outcome === "already_captured" ? "paid" : "unverified";
  };

  let live = await read();
  if (!live) return "unverified";
  if (live.rawStatus === "paid") return onPaid(live);
  if (live.rawStatus === "expired" || live.rawStatus === "cancelled") return "closed";
  if (live.rawStatus !== "created" && live.rawStatus !== "partially_paid") return "unverified";

  try {
    await provider.cancelPaymentRequest(linkId);
    result.linksCancelled++;
    return "unpaid";
  } catch {
    // Razorpay refused: perhaps paid a moment ago. Look again.
    live = await read();
    if (!live) return "unverified";
    if (live.rawStatus === "paid") return onPaid(live);
    // Still unpaid but not cancellable: expire here; a later payment is a
    // flagged late capture (webhook).
    if (["created", "partially_paid", "expired", "cancelled"].includes(live.rawStatus)) {
      return "unpaid";
    }
    return "unverified";
  }
}

export async function expirePendingPayments(
  supabaseAdmin: Client,
  consumers: DispatchConsumers,
  fetchImpl: typeof fetch = fetch,
): Promise<ExpirePendingPaymentsResult> {
  const nowIso = new Date().toISOString();

  const { data: candidates, error: findError } = await supabaseAdmin
    .from("bookings")
    .select("id, organization_id, business_id")
    .eq("status", "PENDING_PAYMENT")
    .lt("hold_expires_at", nowIso);
  if (findError) throw findError;

  const result: ExpirePendingPaymentsResult = {
    candidatesFound: candidates?.length ?? 0,
    bookingsExpired: 0,
    paymentRequestsExpired: 0,
    domainEventsDispatched: 0,
    reconciledPaid: 0,
    linksCancelled: 0,
    skippedUnverified: 0,
    skippedCaptured: 0,
  };

  bookings: for (const booking of candidates ?? []) {
    const { data: requests, error: requestsError } = await supabaseAdmin
      .from("payment_requests")
      .select("*")
      .eq("booking_id", booking.id)
      .in("status", ["CREATED", "PENDING", "CAPTURED"]);
    if (requestsError) throw requestsError;

    if ((requests ?? []).some((r) => r.status === "CAPTURED")) {
      result.skippedCaptured++;
      continue;
    }
    for (const pr of requests ?? []) {
      const reconciled = await reconcileRequest(supabaseAdmin, pr, consumers, fetchImpl, result);
      if (reconciled === "paid") continue bookings;
      if (reconciled === "unverified") {
        result.skippedUnverified++;
        continue bookings;
      }
    }

    const { data: updatedBooking, error: bookingUpdateError } = await supabaseAdmin
      .from("bookings")
      .update({ status: "PAYMENT_EXPIRED" })
      .eq("id", booking.id)
      .eq("status", "PENDING_PAYMENT")
      .select("id")
      .maybeSingle();
    if (bookingUpdateError) throw bookingUpdateError;
    if (!updatedBooking) continue;
    result.bookingsExpired++;

    const { data: expiredRequests, error: prError } = await supabaseAdmin
      .from("payment_requests")
      .update({ status: "EXPIRED" })
      .eq("booking_id", booking.id)
      .in("status", ["CREATED", "PENDING"])
      .select("id");
    if (prError) throw prError;
    result.paymentRequestsExpired += expiredRequests?.length ?? 0;

    for (const paymentRequest of expiredRequests ?? []) {
      const domainEvent = await recordPaymentDomainEvent(supabaseAdmin, {
        eventType: "PAYMENT_EXPIRED",
        organizationId: booking.organization_id,
        businessId: booking.business_id,
        paymentRequestId: paymentRequest.id,
        bookingId: booking.id,
        payload: { reason: "hold_expired" },
      });
      await dispatchPaymentDomainEvent(supabaseAdmin, domainEvent, consumers, fetchImpl);
      result.domainEventsDispatched++;
    }
  }

  return result;
}

/**
 * Best effort, after a booking was cancelled (cancel_booking_atomic closes
 * its open payment requests as CANCELLED in the database): cancels those
 * links at Razorpay too, so the customer can no longer pay them. Never
 * throws — cancelling the booking must not fail because Razorpay is
 * unreachable. A link that cannot be cancelled (or is paid in the meantime)
 * is caught by the webhook as a flagged late capture.
 */
export async function cancelProviderLinksForCancelledBooking(
  supabaseAdmin: Client,
  input: { organizationId: string; bookingId: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ cancelled: number; failed: number }> {
  const outcome = { cancelled: 0, failed: 0 };
  try {
    const { data: requests, error } = await supabaseAdmin
      .from("payment_requests")
      .select("*")
      .eq("organization_id", input.organizationId)
      .eq("booking_id", input.bookingId)
      .eq("status", "CANCELLED")
      .is("captured_at", null);
    if (error) throw error;
    for (const pr of requests ?? []) {
      if (!pr.provider_payment_link_id) continue;
      try {
        await providerFor(supabaseAdmin, pr, fetchImpl).cancelPaymentRequest(
          pr.provider_payment_link_id,
        );
        outcome.cancelled++;
      } catch (err) {
        outcome.failed++;
        console.warn("payment_link:cancel_at_provider_failed", {
          paymentRequestId: pr.id,
          message: (err as Error).message,
        });
      }
    }
  } catch (err) {
    console.warn("payment_link:cancel_lookup_failed", {
      bookingId: input.bookingId,
      message: (err as Error).message,
    });
  }
  return outcome;
}
