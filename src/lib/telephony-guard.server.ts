import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { NormalizedCallStatus } from "./telephony/adapter";
import { checkFeatureAccess } from "./feature-gate.server.ts";

/**
 * Shared server-only telephony authorization, call-state-machine and
 * billing logic. Used by both the inbound webhook route and the outbound
 * call server function so the two flows can never drift into different
 * rules (spec §5: "do not create a parallel authorization system").
 *
 * Every check here re-derives its answer from the database on each call —
 * nothing is cached across requests and nothing is ever taken on the
 * browser's word.
 */

type PhoneNumberRow = Database["public"]["Tables"]["phone_numbers"]["Row"];
type CallLogRow = Database["public"]["Tables"]["call_logs"]["Row"];

export type CallDirection = "inbound" | "outbound";

/**
 * Masks a phone number for safe diagnostic logging — keeps only the last 4
 * digits, e.g. "+919876543210" -> "*********3210". Never log a raw number
 * (customer/caller PII); this is the shared helper every telephony log site
 * should use instead of hand-rolling its own masking.
 */
export function maskPhoneNumber(e164: string | null | undefined): string {
  if (!e164) return "(none)";
  const digitsOnly = e164.replace(/\D/g, "");
  if (digitsOnly.length <= 4) return "*".repeat(digitsOnly.length);
  return "*".repeat(digitsOnly.length - 4) + digitsOnly.slice(-4);
}

/**
 * Resolves the active phone_numbers row for a provider's destination
 * E.164, matching `provider` case-insensitively.
 *
 * Why case-insensitive: `phone_numbers.provider` is free text (no CHECK
 * constraint — see the Phase D telephony migration; the column's own
 * DEFAULT is the lowercase literal 'sarvam'), and every call site across
 * this codebase that filters by provider — telephony, payments, calendar,
 * messaging — compares against a lowercase literal ("vobiz", "exotel",
 * "sarvam", "google", "razorpay", "whatsapp", "instagram"). Nothing
 * validates or normalizes casing where a number is provisioned (the admin
 * "Provision a number" dialog's Provider field is free text), so a number
 * provisioned with provider stored as "Vobiz" silently matched none of
 * this codebase's `.eq("provider", "vobiz")` lookups — a confirmed
 * production incident (+918071580870 reaching vobiz-answer.ts/
 * telephony.ts with a correctly-normalized destination number, but
 * `vobiz_answer:unresolved_call`/`telephony:webhook_unknown_number`
 * regardless). Centralized here, the one shared module both
 * vobiz-answer.ts and telephony.ts already import from for exactly this
 * kind of cross-call-site rule, rather than fixed independently in each.
 *
 * Case-insensitive matching cannot change the result for any row whose
 * provider is already stored in the canonical lowercase form (Exotel's
 * own rows included) — it only widens what also matches, never narrows.
 */
export async function resolveActivePhoneNumberByDestination(
  provider: string,
  destinationE164: string,
): Promise<PhoneNumberRow | null> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data } = await supabaseAdmin
    .from("phone_numbers")
    .select("*")
    .eq("e164", destinationE164)
    .ilike("provider", provider)
    .eq("status", "active")
    .maybeSingle();
  return data ?? null;
}

/* ------------------------------------------------------------------ */
/* Entitlement gate (spec §5)                                          */
/* ------------------------------------------------------------------ */

export interface TelephonyGateResult {
  allowed: boolean;
  reason: string | null;
  phoneNumber: PhoneNumberRow | null;
}

/**
 * Full pre-call authorization check. Reuses the existing `feature_locked()`
 * resolver (customer lock -> explicit feature lock -> entitlement ->
 * payment enforcement -> platform default) for everything account-level,
 * and only adds the checks that are specific to telephony: the number's own
 * provisioning status and inbound/outbound flags and, for outbound calls, an
 * admin pause on any of the customer's numbers (unreadable counts as paused).
 */
export async function checkTelephonyAccess(
  orgId: string,
  phoneNumberId: string,
  direction: CallDirection,
): Promise<TelephonyGateResult> {
  const featureGate = await checkFeatureAccess(orgId, "phone");
  if (!featureGate.allowed) {
    return {
      allowed: false,
      reason: featureGate.reason ?? "Telephony is locked for this customer.",
      phoneNumber: null,
    };
  }

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const { data: number } = await supabaseAdmin
    .from("phone_numbers")
    .select("*")
    .eq("id", phoneNumberId)
    .eq("organization_id", orgId)
    .maybeSingle();
  if (!number)
    return {
      allowed: false,
      reason: "This phone number is not assigned to this organization.",
      phoneNumber: null,
    };
  if (number.status !== "active")
    return {
      allowed: false,
      reason: `This number is ${number.status}, not active.`,
      phoneNumber: number,
    };
  if (direction === "inbound" && !number.inbound_enabled)
    return {
      allowed: false,
      reason: "Inbound calling is disabled on this number.",
      phoneNumber: number,
    };
  if (direction === "outbound" && !number.outbound_enabled)
    return {
      allowed: false,
      reason: "Outbound calling is disabled on this number.",
      phoneNumber: number,
    };
  if (direction === "outbound") {
    // Loaded here: this file is part of the Worker's entry, where a static import would turn that
    // module's string constants into entry exports and the Worker would not start.
    const { OUTBOUND_ADMIN_PAUSED_MESSAGE, pausesOutbound } =
      await import("./number-line-state.ts");
    const { data: lines, error } = await supabaseAdmin
      .from("phone_numbers")
      .select("status, metadata")
      .eq("organization_id", orgId);
    if (error || !lines || lines.some(pausesOutbound))
      return { allowed: false, reason: OUTBOUND_ADMIN_PAUSED_MESSAGE, phoneNumber: number };
  }

  return { allowed: true, reason: null, phoneNumber: number };
}

/* ------------------------------------------------------------------ */
/* Call state machine (spec §7)                                        */
/* ------------------------------------------------------------------ */

/**
 * Task 10 (production incident): a real call reached "answered"/
 * "in_progress" in reality (the transcript shows a full, if broken,
 * conversation) and ended normally, but the provider's "completed"
 * status webhook arrived while call_logs still showed "ringing" — most
 * plausibly an out-of-order or dropped "answered"/"in_progress" webhook
 * delivery (a separate REST callback channel from the media WebSocket
 * that actually runs the call; see voice-runtime.server.ts's own module
 * doc for why these are two independent event streams). Before this fix,
 * `ringing -> completed` was illegal, so the webhook handler
 * (src/routes/api/public/webhooks/telephony.ts) logged
 * `telephony:illegal_transition` and returned without updating the row
 * at all — leaving it stuck at "ringing" forever, with the call's actual
 * duration/billing never recorded. "completed" is added to both
 * "initiated" and "ringing" here, bringing it in line with the OTHER
 * terminal statuses (failed/busy/no_answer/cancelled), which this table
 * already allowed directly from both of those states — this closes an
 * existing asymmetry rather than introducing new leniency. This is NOT a
 * blanket "allow anything" change: every other illegal transition (e.g.
 * completed -> in_progress) is still rejected exactly as before.
 */
/**
 * Every value call_logs.status may hold: what providers report, plus
 * `outcome_unknown` — set by Klyro itself when a start-call request failed
 * ambiguously (see sarvam-outbound-call.server.ts). Providers never emit it.
 */
export type CallLogStatus = NormalizedCallStatus | "outcome_unknown";

const ALLOWED_TRANSITIONS: Record<CallLogStatus, NormalizedCallStatus[]> = {
  initiated: [
    "ringing",
    "answered",
    "in_progress",
    "completed",
    "failed",
    "busy",
    "no_answer",
    "cancelled",
  ],
  ringing: ["answered", "in_progress", "completed", "failed", "busy", "no_answer", "cancelled"],
  answered: ["in_progress", "completed", "failed"],
  in_progress: ["completed", "failed"],
  completed: [],
  failed: [],
  busy: [],
  no_answer: [],
  cancelled: [],
  // Only a final outcome (late webhook or operator resolution) may resolve it.
  outcome_unknown: ["completed", "failed", "busy", "no_answer", "cancelled"],
};

export interface TransitionCheck {
  ok: boolean;
  changed: boolean;
  reason?: string;
}

/** Server-side transition validation (spec §7). Same-state events are a no-op, never an error. */
export function checkCallTransition(current: string, next: NormalizedCallStatus): TransitionCheck {
  if (current === next) return { ok: true, changed: false };
  const from = current as CallLogStatus;
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed) return { ok: true, changed: true }; // unknown legacy status value — do not block, just record
  if (!allowed.includes(next)) {
    return { ok: false, changed: false, reason: `Illegal call transition: ${current} -> ${next}` };
  }
  return { ok: true, changed: true };
}

export const TERMINAL_CALL_STATUSES: NormalizedCallStatus[] = [
  "completed",
  "failed",
  "busy",
  "no_answer",
  "cancelled",
];

/* ------------------------------------------------------------------ */
/* Pricing + billing (spec §12/§13/§14)                                 */
/* ------------------------------------------------------------------ */

const PRICING_KEY: Record<CallDirection, string> = {
  inbound: "voice_minute",
  outbound: "outbound_minute",
};

export interface CallRate {
  customerAmountPerMinute: number;
  providerCostPerMinute: number;
  currency: string;
}

/**
 * Per-minute rate for a call direction, honouring a per-customer pricing
 * override the same way `customer_rate()` does for the customer-safe path —
 * but this runs fully server-side (service_role) so it may also read
 * provider_cost, which customer_rate() deliberately never returns.
 */
export async function getCallRate(orgId: string, direction: CallDirection): Promise<CallRate> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const key = PRICING_KEY[direction];

  const [{ data: rule }, { data: override }] = await Promise.all([
    supabaseAdmin
      .from("pricing_rules")
      .select("customer_amount, provider_cost, currency")
      .eq("key", key)
      .maybeSingle(),
    supabaseAdmin
      .from("organization_pricing_overrides")
      .select("customer_amount, provider_cost")
      .eq("organization_id", orgId)
      .eq("key", key)
      .maybeSingle(),
  ]);

  return {
    customerAmountPerMinute: override?.customer_amount ?? rule?.customer_amount ?? 0,
    providerCostPerMinute: override?.provider_cost ?? rule?.provider_cost ?? 0,
    currency: rule?.currency ?? "INR",
  };
}

/**
 * Pre-dial affordability check for outbound calls (spec §13): the wallet must
 * cover `minutes` minutes — the first minute of this call, plus one for each
 * of the customer's calls still in progress, which are billed only when they end.
 */
export async function walletCanAffordOutbound(orgId: string, minutes = 1): Promise<boolean> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const rate = await getCallRate(orgId, "outbound");
  if (rate.customerAmountPerMinute <= 0) return true;
  const { data, error } = await supabaseAdmin.rpc("wallet_can_afford", {
    _org: orgId,
    _amount: rate.customerAmountPerMinute * Math.max(1, minutes),
  });
  if (error) return false;
  return Boolean(data);
}

/**
 * walletCanAffordOutbound without the organization row lock, for display only
 * (the campaign page's launch checklist): a plain read of the cached balance,
 * so viewing a page never waits on, or holds up, admissions and debits.
 * Enforcement still uses walletCanAffordOutbound and the admission functions.
 */
export async function walletBalanceCoversOutbound(orgId: string, minutes = 1): Promise<boolean> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const rate = await getCallRate(orgId, "outbound");
  if (rate.customerAmountPerMinute <= 0) return true;
  // wallet_balances (migration 20261111090100) is not in the generated types yet.
  const { data, error } = await (supabaseAdmin as unknown as SupabaseClient)
    .from("wallet_balances")
    .select("balance")
    .eq("organization_id", orgId)
    .maybeSingle();
  if (error) return false;
  return Number(data?.balance ?? 0) >= rate.customerAmountPerMinute * Math.max(1, minutes);
}

export interface FinalizeBillingResult {
  customerCharge: number;
  providerCost: number;
  currency: string;
  walletBalance: number;
}

/**
 * Applies the real, final cost of a completed/failed call: rounds duration
 * up to whole minutes (standard telephony billing), atomically debits the
 * wallet (idempotent per call — see debit_wallet_for_call in the Phase D
 * migration), writes the amounts onto call_logs for the admin/customer view,
 * and records one usage_records row so the existing profit/margin dashboard
 * (getProfitAnalytics) picks it up without any changes on its side.
 */
export async function finalizeCallBilling(
  call: Pick<CallLogRow, "id" | "organization_id" | "direction">,
  durationSeconds: number,
): Promise<FinalizeBillingResult> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const direction = (call.direction === "outbound" ? "outbound" : "inbound") as CallDirection;
  const rate = await getCallRate(call.organization_id, direction);
  const billableMinutes = durationSeconds > 0 ? Math.ceil(durationSeconds / 60) : 0;
  const customerCharge = billableMinutes * rate.customerAmountPerMinute;
  const providerCost = billableMinutes * rate.providerCostPerMinute;

  const { data: debitRows, error: debitError } = await supabaseAdmin.rpc("debit_wallet_for_call", {
    _org: call.organization_id,
    _call_id: call.id,
    _amount: customerCharge,
    _description: `${direction} call · ${billableMinutes} min`,
  });
  if (debitError) throw debitError;
  const debit = debitRows?.[0];

  await supabaseAdmin
    .from("call_logs")
    .update({
      customer_charge: customerCharge,
      provider_cost: providerCost,
      currency: rate.currency,
    })
    .eq("id", call.id);

  if (billableMinutes > 0) {
    // The database function uses ON CONFLICT (call_id, kind)
    // WHERE call_id IS NOT NULL to match the existing partial unique index.
    // Keep the RPC signature local until Supabase types are regenerated.
    // Bound to the client: supabase-js's rpc reads `this.rest`, so a
    // detached reference throws "Cannot read properties of undefined
    // (reading 'rest')" on every billed call.
    const recordCallUsage = supabaseAdmin.rpc.bind(supabaseAdmin) as unknown as (
      functionName: string,
      args: Record<string, unknown>,
    ) => PromiseLike<{
      error: { code?: string; message: string } | null;
    }>;

    const { error: usageError } = await recordCallUsage("record_call_usage", {
      p_organization_id: call.organization_id,
      p_call_id: call.id,
      p_kind: "call",
      p_provider: "telephony",
      p_quantity: billableMinutes,
      p_unit: "minute",
      p_provider_cost: providerCost,
      p_billable_cost: customerCharge,
    });

    if (usageError) {
      console.error("telephony:usage_record_failed", {
        callId: call.id,
        code: usageError.code,
        message: usageError.message,
      });
      throw usageError;
    }
  }

  return {
    customerCharge,
    providerCost,
    currency: rate.currency,
    walletBalance: debit?.balance ?? 0,
  };
}
