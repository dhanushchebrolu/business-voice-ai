import type { FeatureKey } from "./features.ts";
import { FEATURE_LABEL } from "./features.ts";

/**
 * Canonical server-side feature/entitlement gate.
 *
 * There is exactly one authorization resolver for "can this organization
 * use this feature right now": the `feature_locked(_org, _feature)`
 * Postgres function (see supabase/migrations/20260902080000_phase_b_
 * entitlements_and_payment_control.sql and 20260907090000_enforce_
 * lifecycle_gate_before_feature_defaults.sql for its precedence — customer
 * lock, explicit admin lock, active entitlement, admin unlock, payment
 * override / global enforcement, then the lifecycle gate before the
 * platform default). This module does not reimplement that precedence in
 * TypeScript — it only calls the RPC and interprets the boolean, exactly
 * like telephony-guard.server.ts's checkTelephonyAccess already did before
 * this file existed (that function now delegates its own "phone" check
 * here too, so there is a single place in the codebase that calls this
 * RPC).
 *
 * `orgId` must always come from a trusted, server-derived source (an RLS-
 * scoped row lookup keyed by the caller's own user_id, or an equivalent
 * membership check) — never from a client-supplied organizationId field,
 * or a customer could name another tenant's organization to probe or
 * bypass its gate. Every caller of this module is responsible for that;
 * this module only answers "is FEATURE locked for ORG", nothing about who
 * is asking.
 */

export interface FeatureGateResult {
  allowed: boolean;
  reason: string | null;
}

export interface FeatureRpcResult {
  data: boolean | null;
  error: { message: string } | null;
}

/**
 * The RPC call itself, isolated behind an injectable dependency purely so
 * checkFeatureAccess/assertFeatureUnlocked's branching (locked / unlocked /
 * RPC error) can be genuinely unit-tested without a live Supabase project —
 * this sandbox cannot reach one. The default implementation, used by every
 * real caller, is the exact same call telephony-guard.server.ts's
 * checkTelephonyAccess made directly before this file existed. This is the
 * same dependency-injection shape already established by
 * public-assistant.functions.ts's runPublicChat/runPublicVoiceTurn — not a
 * new pattern.
 */
async function callFeatureLockedRpc(orgId: string, feature: FeatureKey): Promise<FeatureRpcResult> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin.rpc("feature_locked", { _org: orgId, _feature: feature });
}

async function readClosedReason(orgId: string): Promise<string | null> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { closedCustomerReason } = await import("./sarvam-resume-guard.server.ts");
  return closedCustomerReason(supabaseAdmin, orgId);
}

export async function checkFeatureAccess(
  orgId: string,
  feature: FeatureKey,
  rpc: (orgId: string, feature: FeatureKey) => Promise<FeatureRpcResult> = callFeatureLockedRpc,
  closedReason: (orgId: string) => Promise<string | null> = readClosedReason,
): Promise<FeatureGateResult> {
  // TEMPORARY BACKEND TESTING BYPASS — REMOVE BEFORE PRODUCTION BILLING ENABLEMENT
  //
  // This is the single, canonical entitlement resolver every feature/
  // billing check in the app funnels through (see this file's own module
  // doc). Short-circuiting it here — before the feature_locked() RPC is
  // even called — is therefore sufficient to unblock telephony testing
  // (checkTelephonyAccess's "phone" check, and every payment/setup-fee/
  // lifecycle state feature_locked() itself resolves) without touching:
  //   - billing/payment/subscription/feature-lock TABLES or ROWS (nothing
  //     here writes anything; it only skips a read),
  //   - checkTelephonyAccess's OTHER checks (phone_numbers existence,
  //     status='active', inbound_enabled/outbound_enabled) — those live in
  //     telephony-guard.server.ts, entirely separate from this function,
  //   - agent-configuration validation (telephony-runtime.ts) or webhook
  //     signature verification (exotel-provider.ts) — neither calls this
  //     function at all.
  // Sets `allowed: true` for every org/feature whenever
  // BYPASS_BILLING_GATES=true is set on the Worker, EXCEPT a suspended,
  // cancelled, archived or unknown customer: this is a billing bypass and
  // never opens a closed one (a failed read counts as closed). Must never be
  // enabled in production; remove this block entirely once billing
  // enforcement is ready to go live.
  if (process.env["BYPASS_BILLING_GATES"] === "true") {
    const closed = await closedReason(orgId).catch(() => "unchecked");
    return closed
      ? {
          allowed: false,
          reason: `${FEATURE_LABEL[feature] ?? feature} is not available for this workspace.`,
        }
      : { allowed: true, reason: null };
  }

  const { data: locked, error } = await rpc(orgId, feature);
  if (error) {
    return {
      allowed: false,
      reason: `Could not evaluate ${FEATURE_LABEL[feature] ?? feature} entitlement.`,
    };
  }
  if (locked) {
    return {
      allowed: false,
      reason: `${FEATURE_LABEL[feature] ?? feature} is not available for this workspace yet.`,
    };
  }
  return { allowed: true, reason: null };
}

/**
 * Throws a safe, generic Error (never leaking billing/provider/internal
 * detail — just which feature and that it's unavailable) when `feature` is
 * locked for `orgId`. Matches this codebase's existing convention for
 * authorization failures (assertPlatformAdmin, checkTelephonyAccess's
 * callers) — a plain thrown Error, not a typed result, since a locked
 * feature is an authorization failure, not a validation outcome the caller
 * is expected to branch on.
 */
export async function assertFeatureUnlocked(
  orgId: string,
  feature: FeatureKey,
  rpc?: (orgId: string, feature: FeatureKey) => Promise<FeatureRpcResult>,
  closedReason?: (orgId: string) => Promise<string | null>,
): Promise<void> {
  const gate = await checkFeatureAccess(orgId, feature, rpc, closedReason);
  if (!gate.allowed) {
    throw new Error(gate.reason ?? `${FEATURE_LABEL[feature] ?? feature} is not available.`);
  }
}
