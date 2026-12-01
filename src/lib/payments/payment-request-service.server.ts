/**
 * The one place a payment_requests row (a Razorpay Payment Link) is created,
 * for every caller: the AI booking flow (createPaymentRequestForBooking), a
 * dashboard user (source "manual") and, later, an AI agent outside a booking
 * (source "agent").
 *
 * Mode is never defaulted. Every request names "test" or "live"; the
 * connection used is the business's connection OF THAT MODE, and
 * getRazorpayApiAuth() refuses any other. The database enforces the same
 * (payment_requests.mode must equal its connection's mode).
 *
 * Live links additionally need, all of:
 *   - RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED=true on the deployment (unset
 *     everywhere today, so live links are impossible until someone turns it on);
 *   - for a dashboard link, confirmLive: true (the user confirmed live);
 *   - for an agent or booking link, the business chose its live connection
 *     for agents (use_for_agents).
 *
 * Idempotent: the same idempotency key returns the same row, one active
 * request per booking, a unique-violation race returns the winner, and
 * Razorpay's own reference_id is derived from the key so a retried create
 * cannot open a second link at Razorpay.
 *
 * NEVER writes status "CAPTURED": only a verified webhook may.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { RazorpayPaymentProvider } from "./razorpay-payment-provider.server.ts";
import { PaymentProviderError, type PaymentStatus } from "./payment-provider.ts";
import type { RazorpayMode } from "../razorpay/razorpay-connection.server.ts";
import { paymentAmountMinorUnits } from "./payment-policy.ts";

type Client = SupabaseClient<Database>;
type PaymentRequestRow = Database["public"]["Tables"]["payment_requests"]["Row"];

export class PaymentRequestError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

export interface PaymentRequestRecord {
  id: string;
  bookingId: string | null;
  mode: RazorpayMode;
  status: PaymentStatus;
  amountMinorUnits: number;
  currency: string;
  paymentLinkUrl: string | null;
}

function toRecord(row: PaymentRequestRow): PaymentRequestRecord {
  return {
    id: row.id,
    bookingId: row.booking_id,
    mode: row.mode as RazorpayMode,
    status: row.status as PaymentStatus,
    amountMinorUnits: row.amount_minor_units,
    currency: row.currency,
    paymentLinkUrl: row.payment_link_url,
  };
}

/** Razorpay's minimum Payment Link amount for INR is ₹1 (100 paise). */
const MIN_AMOUNT_MINOR_UNITS = 100;

export function liveLinksEnabled(): boolean {
  return process.env["RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED"] === "true";
}

/** Razorpay's reference_id (max 40 characters, unique per link), derived from our own idempotency key. */
async function providerReferenceId(
  organizationId: string,
  idempotencyKey: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${organizationId}:${idempotencyKey}`),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 40);
}

export interface CreatePaymentLinkRequestInput {
  organizationId: string;
  businessId: string;
  /** Required: never defaulted. */
  mode: RazorpayMode;
  source: "booking" | "manual" | "agent";
  /** Required for source "booking", forbidden otherwise. */
  bookingId?: string | undefined;
  amountMinorUnits: number;
  currency?: string | undefined;
  description: string;
  customerName?: string | undefined;
  customerContact?: string | undefined;
  idempotencyKey: string;
  /** The dashboard user who asked for the link. */
  createdBy?: string | undefined;
  /** A dashboard user explicitly confirmed a LIVE link. */
  confirmLive?: boolean | undefined;
  /** When Razorpay must stop accepting payment (a booking's hold). Omitted: Razorpay's default. */
  expiresAt?: Date | undefined;
  fetchImpl?: typeof fetch;
}

/** Razorpay refuses an expire_by less than 15 minutes ahead; one more minute covers clock skew. */
const MIN_PROVIDER_EXPIRY_MS = 16 * 60_000;

/**
 * When a booking's payment link should stop accepting payment: the hold's
 * own expiry, or Razorpay's minimum if the hold ends sooner. A payment in
 * that short gap after the hold is caught as a late capture (webhook).
 */
export function providerExpiryForHold(
  holdExpiresAt: string | null,
  now = Date.now(),
): Date | undefined {
  if (!holdExpiresAt) return undefined;
  const hold = new Date(holdExpiresAt).getTime();
  if (Number.isNaN(hold)) return undefined;
  return new Date(Math.max(hold, now + MIN_PROVIDER_EXPIRY_MS));
}

export async function createPaymentLinkRequest(
  supabaseAdmin: Client,
  input: CreatePaymentLinkRequestInput,
): Promise<PaymentRequestRecord> {
  if (input.mode !== "test" && input.mode !== "live") {
    throw new PaymentRequestError("Choose test or live mode.", "MODE_REQUIRED");
  }
  if ((input.source === "booking") !== Boolean(input.bookingId)) {
    throw new PaymentRequestError(
      "A booking link needs its booking, and only it.",
      "INVALID_INPUT",
    );
  }
  if (
    !Number.isInteger(input.amountMinorUnits) ||
    input.amountMinorUnits < MIN_AMOUNT_MINOR_UNITS
  ) {
    throw new PaymentRequestError("The amount must be at least ₹1.", "INVALID_AMOUNT");
  }
  const currency = input.currency ?? "INR";
  if (currency !== "INR") {
    // shortcut: INR only, as every ClickAI business is Indian; widen with Razorpay's per-currency minimums.
    throw new PaymentRequestError("Only INR payment links are supported.", "INVALID_INPUT");
  }
  if (!input.idempotencyKey) {
    throw new PaymentRequestError("An idempotency key is required.", "INVALID_INPUT");
  }

  // Same key, same request: return what the first call created.
  const { data: sameKey, error: sameKeyError } = await supabaseAdmin
    .from("payment_requests")
    .select("*")
    .eq("organization_id", input.organizationId)
    .eq("idempotency_key", input.idempotencyKey)
    .maybeSingle();
  if (sameKeyError) throw sameKeyError;
  if (sameKey) {
    if (sameKey.mode !== input.mode || sameKey.business_id !== input.businessId) {
      throw new PaymentRequestError(
        "That idempotency key was already used for a different payment link.",
        "IDEMPOTENCY_CONFLICT",
      );
    }
    return toRecord(sameKey);
  }

  const { data: connection, error: connectionError } = await supabaseAdmin
    .from("razorpay_connections")
    .select("id, connection_status, use_for_agents")
    .eq("organization_id", input.organizationId)
    .eq("business_id", input.businessId)
    .eq("mode", input.mode)
    .maybeSingle();
  if (connectionError) throw connectionError;
  if (!connection || connection.connection_status !== "CONNECTED") {
    throw new PaymentRequestError(
      `This business has no connected ${input.mode} Razorpay account.`,
      "MERCHANT_NOT_CONNECTED",
    );
  }

  if (input.mode === "live") {
    if (!liveLinksEnabled()) {
      throw new PaymentRequestError(
        "Live payment links are switched off on this deployment.",
        "LIVE_DISABLED",
      );
    }
    if (input.source === "manual" && input.confirmLive !== true) {
      throw new PaymentRequestError(
        "Confirm that this is a real (live) payment link.",
        "LIVE_NOT_CONFIRMED",
      );
    }
    if (input.source !== "manual" && !connection.use_for_agents) {
      throw new PaymentRequestError(
        "The live Razorpay connection is not enabled for AI agents.",
        "LIVE_NOT_CONFIRMED",
      );
    }
  }

  const provider = new RazorpayPaymentProvider(
    {
      supabaseAdmin,
      organizationId: input.organizationId,
      businessId: input.businessId,
      connectionId: connection.id,
      mode: input.mode,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    },
    "CONNECTED",
  );

  let result;
  try {
    result = await provider.createPaymentRequest({
      amountMinorUnits: input.amountMinorUnits,
      currency,
      description: input.description,
      customerName: input.customerName,
      customerPhone: input.customerContact,
      customerEmail: undefined,
      idempotencyKey: await providerReferenceId(input.organizationId, input.idempotencyKey),
      notes: {
        source: input.source,
        ...(input.bookingId ? { booking_id: input.bookingId } : {}),
      },
      expiresAt: input.expiresAt,
    });
  } catch (err) {
    if (err instanceof PaymentProviderError) {
      throw new PaymentRequestError(err.message, err.code);
    }
    throw err;
  }

  const { data: inserted, error: insertError } = await supabaseAdmin
    .from("payment_requests")
    .insert({
      organization_id: input.organizationId,
      business_id: input.businessId,
      booking_id: input.bookingId ?? null,
      razorpay_connection_id: connection.id,
      mode: input.mode,
      source: input.source,
      provider: "razorpay",
      provider_payment_link_id: result.providerPaymentLinkId,
      provider_order_id: result.providerOrderId ?? null,
      expires_at: input.expiresAt?.toISOString() ?? null,
      amount_minor_units: input.amountMinorUnits,
      currency,
      description: input.description,
      customer_name: input.customerName ?? null,
      customer_contact: input.customerContact ?? null,
      created_by: input.createdBy ?? null,
      status: result.status === "CAPTURED" ? "PENDING" : result.status,
      payment_link_url: result.paymentLinkUrl,
      idempotency_key: input.idempotencyKey,
    })
    .select("*")
    .single();

  if (insertError) {
    // A concurrent request with the same key, or for the same booking, won
    // the race after our pre-checks: return its row, never a duplicate.
    if (insertError.code === "23505") {
      const { data: winner } = await supabaseAdmin
        .from("payment_requests")
        .select("*")
        .eq("organization_id", input.organizationId)
        .eq("idempotency_key", input.idempotencyKey)
        .maybeSingle();
      if (winner) return toRecord(winner);
      if (input.bookingId) {
        const active = await findActiveBookingRequest(supabaseAdmin, input.bookingId);
        if (active) return toRecord(active);
      }
    }
    throw insertError;
  }
  return toRecord(inserted);
}

async function findActiveBookingRequest(
  supabaseAdmin: Client,
  bookingId: string,
): Promise<PaymentRequestRow | null> {
  const { data, error } = await supabaseAdmin
    .from("payment_requests")
    .select("*")
    .eq("booking_id", bookingId)
    .in("status", ["CREATED", "PENDING", "CAPTURED"])
    .maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * The mode AI agents use for this business: that of the connection the
 * business marked use_for_agents. Null when none is (agents then cannot
 * create links at all; nothing falls back to live).
 */
export async function resolveAgentPaymentMode(
  supabaseAdmin: Client,
  organizationId: string,
  businessId: string,
): Promise<RazorpayMode | null> {
  const { data, error } = await supabaseAdmin
    .from("razorpay_connections")
    .select("mode")
    .eq("organization_id", organizationId)
    .eq("business_id", businessId)
    .eq("use_for_agents", true)
    .maybeSingle();
  if (error) throw error;
  return (data?.mode as RazorpayMode | undefined) ?? null;
}

export interface CreatePaymentRequestForBookingInput {
  organizationId: string;
  businessId: string;
  bookingId: string;
  /**
   * Optional and never trusted: the booked service's current price is
   * charged. A figure that differs from it is refused (PRICE_CHANGED).
   */
  amountMinorUnits?: number | undefined;
  currency?: string | undefined;
  description?: string | undefined;
  idempotencyKey?: string | undefined;
  fetchImpl?: typeof fetch;
}

/** The AI booking flow's payment link: in the business's agent mode, for a booking awaiting payment. */
export async function createPaymentRequestForBooking(
  supabaseAdmin: Client,
  input: CreatePaymentRequestForBookingInput,
): Promise<PaymentRequestRecord> {
  const { data: booking, error: bookingError } = await supabaseAdmin
    .from("bookings")
    .select(
      "id, organization_id, business_id, service_id, status, customer_name, customer_phone, start_at, hold_expires_at",
    )
    .eq("id", input.bookingId)
    .maybeSingle();
  if (bookingError) throw bookingError;
  if (
    !booking ||
    booking.organization_id !== input.organizationId ||
    booking.business_id !== input.businessId
  ) {
    throw new PaymentRequestError(
      "That booking does not belong to your workspace.",
      "BOOKING_NOT_FOUND",
    );
  }
  if (booking.status !== "PENDING_PAYMENT") {
    throw new PaymentRequestError(
      `This booking is not awaiting payment (current status: ${booking.status}).`,
      "INVALID_BOOKING_STATE",
    );
  }

  const existing = await findActiveBookingRequest(supabaseAdmin, input.bookingId);
  if (existing) return toRecord(existing);

  // The price is the booked service's, read now (never cached, never the
  // model's or a caller's figure), from this tenant's own service only.
  if (!booking.service_id) {
    throw new PaymentRequestError(
      "This booking has no service, so there is no price to charge.",
      "INVALID_AMOUNT",
    );
  }
  const { data: service, error: serviceError } = await supabaseAdmin
    .from("services")
    .select("id, name, price, currency, is_active")
    .eq("id", booking.service_id)
    .eq("organization_id", input.organizationId)
    .eq("business_id", input.businessId)
    .maybeSingle();
  if (serviceError) throw serviceError;
  if (!service || !service.is_active || service.price == null || service.price <= 0) {
    throw new PaymentRequestError(
      "This booking's service has no price set, so no payment link can be created.",
      "INVALID_AMOUNT",
    );
  }
  const amountMinorUnits = paymentAmountMinorUnits(Number(service.price));
  if (input.amountMinorUnits !== undefined && input.amountMinorUnits !== amountMinorUnits) {
    throw new PaymentRequestError(
      `The price of ${service.name} is now ${service.currency} ${(amountMinorUnits / 100).toFixed(2)}. Tell the customer the current price; no link was created.`,
      "PRICE_CHANGED",
    );
  }
  if (input.currency !== undefined && input.currency !== service.currency) {
    throw new PaymentRequestError(
      `${service.name} is priced in ${service.currency}; no link was created.`,
      "PRICE_CHANGED",
    );
  }

  const mode = await resolveAgentPaymentMode(supabaseAdmin, input.organizationId, input.businessId);
  if (!mode) {
    throw new PaymentRequestError(
      "This business has not chosen a Razorpay connection for AI agents.",
      "MERCHANT_NOT_CONNECTED",
    );
  }

  return createPaymentLinkRequest(supabaseAdmin, {
    organizationId: input.organizationId,
    businessId: input.businessId,
    mode,
    source: "booking",
    bookingId: input.bookingId,
    amountMinorUnits,
    currency: service.currency,
    description: input.description ?? `${service.name}, booking on ${booking.start_at}`,
    customerName: booking.customer_name ?? undefined,
    customerContact: booking.customer_phone ?? undefined,
    idempotencyKey: input.idempotencyKey ?? `payment_request:${input.bookingId}`,
    // The link stops accepting payment when the booking's hold ends.
    expiresAt: providerExpiryForHold(booking.hold_expires_at),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
}
