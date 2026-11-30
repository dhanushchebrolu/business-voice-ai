import { assertNotProtected } from "@/lib/protected-customers";
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { assertPlatformAdmin, writeAudit, type PlatformAdmin } from "@/lib/platform-admin.server";
import { getTelephonyAdapter, providerStatus, TELEPHONY_PROVIDERS } from "@/lib/telephony.server";
import { runProvisioning } from "@/lib/provisioning-runs.server";
import { TelephonyAdapterError } from "@/lib/telephony/adapter";
import { VobizTelephonyAdapter } from "@/lib/telephony/vobiz-provider";
import type { Json } from "@/integrations/supabase/types";
import { UNRESOLVED_SARVAM_STATUSES } from "@/lib/sarvam-call-review";
import {
  activateAssignedNumber,
  pauseReportOf,
  removeAdminHold,
  setAssignedNumberDirection,
  assignNumberToOrganization,
  findOtherE164Holder,
  NUMBER_HELD_MESSAGE,
  releaseAssignedNumber,
  suspendAssignedNumber,
} from "@/lib/phone-number-assignment.server";

/** The owner the admin's screen showed (null: the pool). A change since then is refused. */
function requireExpectedOwner(input: { expectedOrgId?: string | null }) {
  if (input.expectedOrgId !== null && typeof input.expectedOrgId !== "string")
    throw new Error("expectedOrgId is required: the current owner, or null for the pool");
}

/**
 * Admin telephony control plane: phone-number lifecycle and the
 * cross-organization call list. Every mutation goes through
 * assertPlatformAdmin (capability "numbers.write", already defined before
 * Phase D) and is audited. Customers never reach these functions —
 * their own read-only views (numbersQuery/callsQuery in workspace.ts) go
 * straight to Supabase under RLS + the column-level grants added by the
 * Phase D migration.
 */

/* ------------------------------------------------------------------ */
/* Phone numbers                                                       */
/* ------------------------------------------------------------------ */

export const listTelephonyProviderDefs = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "customers.read");
    return { providers: providerStatus(), definitions: TELEPHONY_PROVIDERS };
  });

export const listPhoneNumbers = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input?: { orgId?: string; status?: string; search?: string }) => input ?? {})
  .handler(async ({ data, context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "customers.read");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    let query = supabaseAdmin
      .from("phone_numbers")
      .select("*")
      .order("created_at", { ascending: false });
    if (data.orgId) query = query.eq("organization_id", data.orgId);
    if (data.status) query = query.eq("status", data.status);
    if (data.search) query = query.ilike("e164", `%${data.search}%`);
    const { data: numbers, error } = await query;
    if (error) throw error;

    const orgIds = [
      ...new Set((numbers ?? []).map((n) => n.organization_id).filter((id): id is string => !!id)),
    ];
    const { data: orgs } = orgIds.length
      ? await supabaseAdmin.from("organizations").select("id, client_id, name").in("id", orgIds)
      : { data: [] as { id: string; client_id: string; name: string }[] };
    const orgById = new Map((orgs ?? []).map((o) => [o.id, o]));

    return (numbers ?? []).map((n) => ({
      ...n,
      clientId: (n.organization_id && orgById.get(n.organization_id)?.client_id) || "—",
      customerName:
        (n.organization_id && orgById.get(n.organization_id)?.name) ||
        (n.organization_id ? "Unknown" : "Unassigned (pool)"),
    }));
  });

interface ImportPoolNumberInput {
  provider: string;
  e164: string;
  country?: string;
  displayNumber?: string;
  providerNumberId?: string;
  monthlyPrice?: number;
  reason: string;
}

/**
 * Adds an already-acquired number to the unassigned pool (organization_id
 * NULL, status 'available') instead of attaching it to a client directly.
 * This is the supply side of automatic provisioning: an admin buys/imports
 * numbers ahead of demand here and assigns one to a customer with
 * reassignPhoneNumber; nothing hands them out automatically. Schema:
 * 20260912160000_phone_number_pool.sql.
 */
export const importPhoneNumberToPool = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: ImportPoolNumberInput) => {
    if (!input?.provider) throw new Error("provider is required");
    if (!input.e164?.trim()) throw new Error("e164 is required");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    if (await findOtherE164Holder(supabaseAdmin, data.e164)) throw new Error(NUMBER_HELD_MESSAGE);

    const { data: row, error } = await supabaseAdmin
      .from("phone_numbers")
      .insert({
        organization_id: null,
        e164: data.e164,
        display_number: data.displayNumber ?? data.e164,
        country: data.country ?? "IN",
        provider: data.provider,
        provider_number_id: data.providerNumberId ?? null,
        status: "available",
        inbound_enabled: false,
        outbound_enabled: false,
        monthly_price: data.monthlyPrice ?? null,
        purchased_at: new Date().toISOString(),
        provisioned_by: admin.userId,
      })
      .select("id")
      .single();
    if (error) {
      if ((error as { code?: string }).code === "23505")
        throw new Error("This number is already in the pool or assigned to a client.");
      throw error;
    }

    await writeAudit(admin, {
      action: "NUMBER_IMPORTED_TO_POOL",
      entityType: "phone_number",
      entityId: row.id,
      organizationId: null,
      newValue: { e164: data.e164, provider: data.provider },
      reason: data.reason,
    });
    return { id: row.id, e164: data.e164 };
  });

interface ProvisionNumberInput {
  orgId: string;
  provider: string;
  purchase: boolean;
  country?: string;
  prefix?: string;
  /** required when purchase is false — a number already bought in the provider's own console */
  e164?: string;
  providerNumberId?: string;
  displayNumber?: string;
  reason: string;
}

/** Provisions a new number — either purchased through the provider adapter, or manually attached. */
export const provisionPhoneNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: ProvisionNumberInput) => {
    if (!input?.orgId) throw new Error("orgId is required");
    if (!input.provider) throw new Error("provider is required");
    if (!input.purchase && !input.e164)
      throw new Error("e164 is required when not purchasing through the provider");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    assertNotProtected(data.orgId, "assigning a number");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: org } = await supabaseAdmin
      .from("organizations")
      .select("id, name")
      .eq("id", data.orgId)
      .maybeSingle();
    if (!org) throw new Error("Client not found");
    // Before anything is bought: a closed customer is given no number.
    const { closedCustomerReason } = await import("@/lib/sarvam-resume-guard.server");
    const closedBefore = await closedCustomerReason(supabaseAdmin, data.orgId);
    if (closedBefore) throw new Error(`No number was provisioned: ${closedBefore}.`);

    let e164 = data.e164 ?? "";
    let providerNumberId = data.providerNumberId ?? null;
    let displayNumber = data.displayNumber ?? data.e164 ?? "";
    let monthlyPrice: number | null = null;

    if (data.purchase) {
      const adapter = getTelephonyAdapter(data.provider);
      if (!adapter)
        throw new Error(`${data.provider} is not connected. Configure its credentials first.`);
      const provisioned = await adapter.provisionNumber({
        country: data.country ?? "IN",
        prefix: data.prefix,
      });
      e164 = provisioned.e164;
      providerNumberId = provisioned.providerNumberId;
      displayNumber = provisioned.displayNumber;
      monthlyPrice = provisioned.monthlyPrice;
    }

    if (await findOtherE164Holder(supabaseAdmin, e164)) throw new Error(NUMBER_HELD_MESSAGE);
    // Again at the write itself; the database trigger makes the same check atomically.
    const closedNow = await closedCustomerReason(supabaseAdmin, data.orgId);
    if (closedNow)
      throw new Error(
        `The number was not assigned: ${closedNow}.${data.purchase ? ` ${e164} was bought: import it to the pool.` : ""}`,
      );

    const { data: row, error } = await supabaseAdmin
      .from("phone_numbers")
      .insert({
        organization_id: data.orgId,
        e164,
        display_number: displayNumber,
        country: data.country ?? "IN",
        provider: data.provider,
        provider_number_id: providerNumberId,
        status: "provisioning",
        inbound_enabled: false,
        outbound_enabled: false,
        monthly_price: monthlyPrice,
        purchased_at: new Date().toISOString(),
        provisioned_by: admin.userId,
      })
      .select("id")
      .single();
    if (error) throw error;

    await writeAudit(admin, {
      action: "NUMBER_PROVISIONED",
      entityType: "phone_number",
      entityId: row.id,
      organizationId: data.orgId,
      newValue: { e164, provider: data.provider, purchased: data.purchase },
      reason: data.reason,
    });
    return { id: row.id, e164 };
  });

/** Records a suspend or release that paused only part of what it had to, then rethrows. */
const auditIncompletePause =
  (
    admin: PlatformAdmin,
    action: string,
    data: { numberId: string; expectedOrgId: string | null; reason: string },
  ) =>
  async (err: Error): Promise<never> => {
    const report = pauseReportOf(err);
    if (report)
      await writeAudit(admin, {
        action,
        entityType: "phone_number",
        entityId: data.numberId,
        organizationId: data.expectedOrgId,
        newValue: { ...report },
        reason: data.reason,
      });
    throw err;
  };

/** Marks a provisioning number active and ready to receive traffic. */
export const activatePhoneNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { numberId: string; expectedOrgId: string | null; reason: string }) => {
    if (!input?.numberId) throw new Error("numberId is required");
    requireExpectedOwner(input);
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Serialized with provisioning; a suspended number's line is resumed here and nowhere else.
    const before = await activateAssignedNumber(supabaseAdmin, {
      numberId: data.numberId,
      expectedOrgId: data.expectedOrgId,
    }).catch(auditIncompletePause(admin, "NUMBER_REACTIVATE_INCOMPLETE", data));

    await writeAudit(admin, {
      action: before.status === "suspended" ? "NUMBER_REACTIVATED" : "NUMBER_ASSIGNED",
      entityType: "phone_number",
      entityId: data.numberId,
      organizationId: before.organization_id,
      oldValue: before,
      newValue: { status: "active" },
      reason: data.reason,
    });
    return { ok: true as const };
  });

/** Moves a number to a different organization (or from the pool) — see assignNumberToOrganization for the rules. */
export const reassignPhoneNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      numberId: string;
      toOrgId: string;
      expectedOrgId: string | null;
      reason: string;
    }) => {
      if (!input?.numberId || !input.toOrgId) throw new Error("numberId and toOrgId are required");
      requireExpectedOwner(input);
      if (!input.reason?.trim()) throw new Error("A reason is required");
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const before = await assignNumberToOrganization(supabaseAdmin, {
      numberId: data.numberId,
      toOrgId: data.toOrgId,
      expectedOrgId: data.expectedOrgId,
    });

    await writeAudit(admin, {
      action: "NUMBER_REASSIGNED",
      entityType: "phone_number",
      entityId: data.numberId,
      organizationId: data.toOrgId,
      oldValue: { organization_id: before.organization_id, e164: before.e164 },
      newValue: { organization_id: data.toOrgId },
      reason: data.reason,
    });
    return { ok: true as const };
  });

export const suspendPhoneNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { numberId: string; expectedOrgId: string | null; reason: string }) => {
    if (!input?.numberId) throw new Error("numberId is required");
    requireExpectedOwner(input);
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Under the number's lock; its Sarvam deployment is paused and confirmed first.
    const before = await suspendAssignedNumber(supabaseAdmin, {
      numberId: data.numberId,
      expectedOrgId: data.expectedOrgId,
      reason: data.reason,
    }).catch(auditIncompletePause(admin, "NUMBER_SUSPEND_INCOMPLETE", data));

    await writeAudit(admin, {
      action: "NUMBER_SUSPENDED",
      entityType: "phone_number",
      entityId: data.numberId,
      organizationId: before.organization_id,
      oldValue: before,
      newValue: { status: "suspended" },
      reason: data.reason,
    });
    return { ok: true as const };
  });

export const releasePhoneNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { numberId: string; expectedOrgId: string | null; reason: string }) => {
    if (!input?.numberId) throw new Error("numberId is required");
    requireExpectedOwner(input);
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Under the number's lock; its Sarvam deployment is paused and confirmed first.
    const before = await releaseAssignedNumber(supabaseAdmin, {
      numberId: data.numberId,
      expectedOrgId: data.expectedOrgId,
    }).catch(auditIncompletePause(admin, "NUMBER_RELEASE_INCOMPLETE", data));

    // Given back to the provider only once ClickAI has released it.
    if (before.provider_number_id) {
      const adapter = getTelephonyAdapter(before.provider);
      if (adapter) {
        try {
          await adapter.releaseNumber(before.provider_number_id);
        } catch (err) {
          console.error("telephony:release_provider_number_failed", (err as Error).message);
          // The platform-side release stands; the admin can retry at the provider.
        }
      }
    }

    await writeAudit(admin, {
      action: "NUMBER_RELEASED",
      entityType: "phone_number",
      entityId: data.numberId,
      organizationId: before.organization_id,
      oldValue: { status: before.status, e164: before.e164 },
      newValue: { status: "released" },
      reason: data.reason,
    });
    return { ok: true as const };
  });

export const setNumberDirection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      numberId: string;
      direction: "inbound" | "outbound";
      enabled: boolean;
      expectedOrgId: string | null;
      reason: string;
    }) => {
      if (!input?.numberId) throw new Error("numberId is required");
      if (input.direction !== "inbound" && input.direction !== "outbound")
        throw new Error("Invalid direction");
      if (typeof input.enabled !== "boolean") throw new Error("enabled must be true or false");
      requireExpectedOwner(input);
      if (!input.reason?.trim()) throw new Error("A reason is required");
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { before, warning } = await setAssignedNumberDirection(supabaseAdmin, {
      numberId: data.numberId,
      expectedOrgId: data.expectedOrgId,
      direction: data.direction,
      enabled: data.enabled,
    });
    const column = data.direction === "inbound" ? "inbound_enabled" : "outbound_enabled";

    await writeAudit(admin, {
      action: data.direction === "inbound" ? "NUMBER_INBOUND_SET" : "NUMBER_OUTBOUND_SET",
      entityType: "phone_number",
      entityId: data.numberId,
      organizationId: before.organization_id,
      oldValue: { [column]: before[column] },
      newValue: { [column]: data.enabled, ...(warning ? { warning } : {}) },
      reason: data.reason,
    });
    return { ok: true as const, warning };
  });

/** Lifts an admin hold on a number. Starts nothing by itself. */
export const removeNumberHold = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { numberId: string; expectedOrgId: string | null; reason: string }) => {
    if (!input?.numberId) throw new Error("numberId is required");
    requireExpectedOwner(input);
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const before = await removeAdminHold(supabaseAdmin, {
      numberId: data.numberId,
      expectedOrgId: data.expectedOrgId,
    });
    await writeAudit(admin, {
      action: "NUMBER_HOLD_REMOVED",
      entityType: "phone_number",
      entityId: data.numberId,
      organizationId: before.organization_id,
      oldValue: { hold: before.hold },
      newValue: { hold: null },
      reason: data.reason,
    });
    return { ok: true as const };
  });

/**
 * Runs one organization's provisioning job now — the admin-facing "Retry"
 * action. The same run and pipeline the customer's submission uses
 * (provisioning-runs.server.ts), so it is not a second, admin-only
 * implementation. Useful once an admin has finished a manual Sarvam step.
 */
export const retryProvisioning = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { orgId: string; reason: string }) => {
    if (!input?.orgId) throw new Error("orgId is required");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Same run mechanism as the payment webhook: never in parallel with it.
    const run = await runProvisioning(supabaseAdmin, {
      organizationId: data.orgId,
      trigger: "admin_retry",
      createdBy: admin.userId,
      force: true,
    });
    if (!run.claimed || !run.result)
      throw new Error("Provisioning is already running for this customer. Try again in a minute.");
    const result = run.result;

    await writeAudit(admin, {
      action: "PROVISIONING_RETRIED",
      entityType: "organization",
      entityId: data.orgId,
      organizationId: data.orgId,
      newValue: {
        provisioningRunId: run.runId,
        runStatus: run.status,
        phoneNumberId: result.phoneNumberId,
        numberClaimedNow: result.numberClaimedNow,
        deploymentCreatedNow: result.deploymentCreatedNow,
        note: result.note,
      },
      reason: data.reason,
    });

    return result;
  });

/* ------------------------------------------------------------------ */
/* Calls (admin, platform-wide, with financials)                       */
/* ------------------------------------------------------------------ */

export interface AdminCallRow {
  id: string;
  organizationId: string;
  clientId: string;
  customerName: string;
  phoneNumberId: string | null;
  direction: string;
  callerNumber: string | null;
  destinationNumber: string | null;
  status: string;
  durationSeconds: number;
  customerCharge: number;
  providerCost: number;
  grossProfit: number;
  currency: string;
  startedAt: string;
  endedAt: string | null;
  provider: string;
  /** Whether the provider's call/attempt id is known (the value itself isn't sent to the browser). */
  hasProviderCallId: boolean;
  /** Sarvam outbound only: pending | done | failed (billing + campaign outcome). */
  finalizationState: string | null;
  finalizationError: string | null;
  /** provider | operator | start_failure | legacy */
  resolutionSource: string | null;
  /** The provider reported a different outcome after an operator resolved the call. */
  resolutionConflict: boolean;
}

export const listAllCalls = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input?: {
      orgId?: string;
      status?: string;
      direction?: string;
      limit?: number;
      needsReview?: boolean;
    }) => input ?? {},
  )
  .handler(async ({ data, context }): Promise<AdminCallRow[]> => {
    await assertPlatformAdmin(context.supabase, context.userId, "billing.read");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    let query = supabaseAdmin
      .from("call_logs")
      .select("*")
      .order("started_at", { ascending: false })
      .limit(Math.min(data.limit ?? 300, 1000));
    if (data.orgId) query = query.eq("organization_id", data.orgId);
    if (data.status) query = query.eq("status", data.status);
    if (data.direction) query = query.eq("direction", data.direction);
    // Same rules as needsSarvamReview (sarvam-call-review.ts), as a query:
    // unresolved calls, unfinished finalization, or a provider/operator conflict.
    if (data.needsReview)
      query = query
        .eq("provider", "sarvam")
        .eq("direction", "outbound")
        .or(
          `status.in.(${UNRESOLVED_SARVAM_STATUSES.join(",")}),finalization_state.in.(pending,failed),resolution_conflict.eq.true`,
        );
    const { data: calls, error } = await query;
    if (error) throw error;

    const orgIds = [...new Set((calls ?? []).map((c) => c.organization_id))];
    const { data: orgs } = orgIds.length
      ? await supabaseAdmin.from("organizations").select("id, client_id, name").in("id", orgIds)
      : { data: [] as { id: string; client_id: string; name: string }[] };
    const orgById = new Map((orgs ?? []).map((o) => [o.id, o]));

    return (calls ?? []).map((c) => ({
      id: c.id,
      organizationId: c.organization_id,
      clientId: orgById.get(c.organization_id)?.client_id ?? "—",
      customerName: orgById.get(c.organization_id)?.name ?? "Unknown",
      phoneNumberId: c.phone_number_id,
      direction: c.direction,
      callerNumber: c.caller_number,
      destinationNumber: c.destination_number,
      status: c.status,
      durationSeconds: c.duration_seconds,
      customerCharge: c.customer_charge,
      providerCost: c.provider_cost,
      grossProfit: c.gross_profit ?? c.customer_charge - c.provider_cost,
      currency: c.currency,
      startedAt: c.started_at,
      endedAt: c.ended_at,
      provider: c.provider,
      hasProviderCallId: Boolean(c.provider_call_id),
      finalizationState: c.finalization_state,
      finalizationError: c.finalization_error,
      resolutionSource: c.resolution_source,
      resolutionConflict: c.resolution_conflict,
    }));
  });

/* ------------------------------------------------------------------ */
/* Vobiz connection test (development/testing provider)                */
/* ------------------------------------------------------------------ */

export interface VobizConnectivityTestResult {
  credentialsConfigured: boolean;
  probe: { attempted: boolean; ok: boolean; status: number | null; message: string | null };
}

/**
 * Read-only "are these Vobiz credentials actually valid" check — Step 10's
 * "safe development-only connection test". Never places a call and never
 * purchases a number: the only network request it makes is
 * `listInventoryNumbers("IN")`, a real, already-implemented GET request
 * (VobizTelephonyAdapter.listInventoryNumbers, also used by
 * `provisionNumber`) that is inherently read-only. A 401/403 from that
 * call means the credentials are wrong; any other successful response
 * (even an empty inventory list) means auth succeeded. Never displays the
 * configured Auth Token — only whether it's present and whether the probe
 * succeeded, mirroring testSarvamConnectivity's established pattern.
 */
export const testVobizConnectivity = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<VobizConnectivityTestResult> => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "customers.read");

    const status = providerStatus().find((p) => p.id === "vobiz");
    const result: VobizConnectivityTestResult = {
      credentialsConfigured: Boolean(status?.configured),
      probe: { attempted: false, ok: false, status: null, message: null },
    };

    if (result.credentialsConfigured) {
      result.probe.attempted = true;
      const adapter = getTelephonyAdapter("vobiz");
      try {
        if (!adapter || !(adapter instanceof VobizTelephonyAdapter))
          throw new Error("Vobiz adapter is not available.");
        const numbers = await adapter.listInventoryNumbers("IN");
        result.probe.ok = true;
        result.probe.status = 200;
        result.probe.message = `Authenticated — ${numbers.length} number(s) visible in India inventory.`;
      } catch (err) {
        // TelephonyAdapterError messages never include the auth header
        // values (see VobizTelephonyAdapter's fetch error handling) — safe
        // to surface as-is to an admin.
        result.probe.ok = false;
        result.probe.status = err instanceof TelephonyAdapterError ? err.status : null;
        result.probe.message = (err as Error).message;
      }
    }

    await writeAudit(admin, {
      action: "VOBIZ_CONNECTIVITY_TEST",
      entityType: "platform",
      entityId: null,
      organizationId: null,
      newValue: result as unknown as Json,
      reason: "Provider connectivity test",
    });

    return result;
  });
