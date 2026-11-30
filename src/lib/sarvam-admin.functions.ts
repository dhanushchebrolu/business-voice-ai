import { assertNotProtected } from "@/lib/protected-customers";
import { createServerFn } from "@tanstack/react-start";
import { normalizeCustomerPhone } from "@/lib/phone-number";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { assertPlatformAdmin, writeAudit } from "@/lib/platform-admin.server";
import { getTelephonyAdapter, validateSarvamEnv } from "@/lib/telephony.server";
import { SarvamTelephonyAdapter } from "@/lib/telephony/sarvam-provider.server";
import { TelephonyAdapterError } from "@/lib/telephony/adapter";
import { createInboundDeploymentForNumbers } from "@/lib/sarvam-inbound-deployment.server";
import {
  IDEMPOTENCY_KEY_PATTERN,
  INVALID_DESTINATION_MESSAGE,
  sendSarvamInstantOutboundCall,
} from "@/lib/sarvam-outbound-call.server";
import { loadCallDetail, placeSarvamCallForOrganization } from "@/lib/sarvam-admin-calls.server";
import {
  START_FAILURE_DECISIONS,
  type StartFailureDecision,
} from "@/lib/start-failure-review.server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";

/**
 * A Sarvam campaign's raw response body, as passed through to the admin
 * caller for now (no Klyro-side campaign schema exists yet — out of scope
 * for this phase). Cast from Record<string, unknown> to Json at the
 * boundary: it always originates from a real, already-JSON-parsed HTTP
 * response body (see sarvam-api-client.server.ts), so this is a type-level
 * bridge, not a data-shape assumption — createServerFn's serialization
 * validator requires a concrete JSON-compatible type, and `unknown` values
 * inside a plain object do not satisfy it.
 */
function toJson(value: Record<string, unknown>): Json {
  return value as unknown as Json;
}

/**
 * Admin-only Sarvam provider-mapping control plane (V1 manual-onboarding
 * architecture — see SARVAM_TELEPHONY_MIGRATION_FINAL_REPORT.md and the
 * approved design/security review for the full rationale).
 *
 * Sarvam app/agent creation, connection creation, and managed-number
 * rental are manual steps performed in Sarvam's own dashboard — no public
 * API was found for any of them, and none is guessed here. What these
 * functions automate is everything AFTER that manual step: recording the
 * resulting Sarvam identifiers against Klyro's own records, and calling
 * Sarvam's management APIs (deployments, campaigns) to act on them — each
 * such call is a real HTTP request (see sarvam-provider.server.ts /
 * sarvam-api-client.server.ts for verification status), never faked.
 *
 * Every mutation here goes through assertPlatformAdmin and is audited,
 * exactly like telephony-admin.functions.ts. Customers never reach these
 * functions; their own read-only views go straight to Supabase under RLS
 * plus the column-level grants the Sarvam migration added (see the
 * 20260908110000 migration's comments for exactly why agent_configs needed
 * a grant correction and phone_numbers/telephony_connections did not).
 */

/* ------------------------------------------------------------------ */
/* 1. Klyro agent -> Sarvam app mapping                                 */
/* ------------------------------------------------------------------ */

interface SetSarvamAppMappingInput {
  agentConfigId: string;
  sarvamAppId: string;
  sarvamAppVersion: number;
  reason: string;
}

export const setSarvamAppMapping = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: SetSarvamAppMappingInput) => {
    if (!input?.agentConfigId) throw new Error("agentConfigId is required");
    if (!input.sarvamAppId?.trim()) throw new Error("sarvamAppId is required");
    if (!Number.isInteger(input.sarvamAppVersion) || input.sarvamAppVersion < 1)
      throw new Error("sarvamAppVersion must be a positive integer");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // A customer whose number is already live keeps its business data:
    // Sarvam is moved and verified first, and ClickAI's mapping changes only
    // after that passes (sarvam-live-remap.server.ts).
    const { data: target, error: targetError } = await supabaseAdmin
      .from("agent_configs")
      .select("id, organization_id")
      .eq("id", data.agentConfigId)
      .maybeSingle();
    if (targetError) throw targetError;
    if (!target) throw new Error("Agent not found");
    const { findLiveNumber, remapLiveAgent, defaultLiveRemapDeps } =
      await import("@/lib/sarvam-live-remap.server");
    const live = await findLiveNumber(supabaseAdmin, target.organization_id, target.id);
    if (live) {
      const result = await remapLiveAgent(
        supabaseAdmin,
        {
          organizationId: target.organization_id,
          agentConfigId: target.id,
          number: live,
          appId: data.sarvamAppId,
          appVersion: data.sarvamAppVersion,
        },
        await defaultLiveRemapDeps(),
      );
      await writeAudit(admin, {
        action:
          result.outcome === "verified"
            ? "SARVAM_APP_MAPPING_SET"
            : "SARVAM_APP_MAPPING_NOT_APPLIED",
        entityType: "agent_config",
        entityId: data.agentConfigId,
        organizationId: target.organization_id,
        newValue: {
          sarvam_app_id: data.sarvamAppId.trim(),
          sarvam_app_version: data.sarvamAppVersion,
          live_reverification: result.outcome,
        },
        reason: data.reason,
      });
      if (result.outcome !== "verified") throw new Error(result.detail);
      return { ok: true as const, deploymentSync: { items: [] }, liveReverification: result };
    }

    // Validation, master-agent refusal, the one-app-per-agent rule and
    // same-org number linking live in one shared place.
    const { applySarvamAgentMapping, masterAgentAppId } =
      await import("@/lib/sarvam-agent-registration.server");
    const mapped = await applySarvamAgentMapping(supabaseAdmin, {
      agentConfigId: data.agentConfigId,
      sarvamAppId: data.sarvamAppId,
      sarvamAppVersion: data.sarvamAppVersion,
      masterAgentAppId: masterAgentAppId(),
    });

    await writeAudit(admin, {
      action: "SARVAM_APP_MAPPING_SET",
      entityType: "agent_config",
      entityId: data.agentConfigId,
      organizationId: mapped.organizationId,
      oldValue: mapped.before,
      newValue: { sarvam_app_id: data.sarvamAppId, sarvam_app_version: data.sarvamAppVersion },
      reason: data.reason,
    });

    // Existing deployments follow the new mapping (version + result webhook);
    // a failure here never undoes the mapping, it is reported for a retry.
    const { syncAgentDeployments } = await import("@/lib/sarvam-inbound-deployment.server");
    const deploymentSync = await syncAgentDeployments(supabaseAdmin, data.agentConfigId).catch(
      (err: Error) => ({ items: [], error: err.message }),
    );
    return { ok: true as const, deploymentSync };
  });

/* ------------------------------------------------------------------ */
/* 1b. Reusable Sarvam application templates                            */
/* ------------------------------------------------------------------ */

const EMPLOYEE_TYPE_IDS = ["receptionist", "sales_executive", "customer_care_executive"] as const;

/**
 * Shared templates (one Sarvam app used by several customers' agents) stay
 * off until this server explicitly allows them: Sarvam's runtime isolation,
 * versioning and concurrency for one app across many tenants are not yet
 * verified against Sarvam's documentation or a live test. Dedicated
 * templates (one agent each) are always allowed.
 */
export function sharedSarvamApplicationsEnabled(): boolean {
  return process.env["SARVAM_SHARED_APPLICATIONS_ENABLED"] === "true";
}

export const listSarvamApplications = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("sarvam_applications")
      .select("id, name, employee_type, sarvam_app_id, sarvam_app_version, is_shared, notes")
      .order("name")
      .order("sarvam_app_version", { ascending: false });
    if (error) throw error;
    return { applications: data ?? [], sharedEnabled: sharedSarvamApplicationsEnabled() };
  });

interface RegisterSarvamApplicationInput {
  name: string;
  employeeType: (typeof EMPLOYEE_TYPE_IDS)[number];
  sarvamAppId: string;
  sarvamAppVersion: number;
  isShared: boolean;
  notes?: string;
  reason: string;
}

export const registerSarvamApplication = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: RegisterSarvamApplicationInput) => {
    if (!input?.name?.trim()) throw new Error("A name is required");
    if (!EMPLOYEE_TYPE_IDS.includes(input.employeeType)) throw new Error("Unknown employee type");
    if (!input.sarvamAppId?.trim()) throw new Error("sarvamAppId is required");
    if (!Number.isInteger(input.sarvamAppVersion) || input.sarvamAppVersion < 1)
      throw new Error("sarvamAppVersion must be a positive integer");
    if (typeof input.isShared !== "boolean") throw new Error("isShared is required");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: row, error } = await supabaseAdmin
      .from("sarvam_applications")
      .insert({
        name: data.name.trim(),
        employee_type: data.employeeType,
        sarvam_app_id: data.sarvamAppId.trim(),
        sarvam_app_version: data.sarvamAppVersion,
        is_shared: data.isShared,
        notes: data.notes?.trim() || null,
        created_by: context.userId,
      })
      .select("id")
      .single();
    if (error) {
      if ((error as { code?: string }).code === "23505")
        throw new Error("This Sarvam app version is already registered.");
      throw error;
    }
    await writeAudit(admin, {
      action: "SARVAM_APPLICATION_REGISTERED",
      entityType: "sarvam_application",
      entityId: row.id,
      newValue: {
        name: data.name.trim(),
        employee_type: data.employeeType,
        sarvam_app_id: data.sarvamAppId.trim(),
        sarvam_app_version: data.sarvamAppVersion,
        is_shared: data.isShared,
      },
      reason: data.reason,
    });
    return { id: row.id };
  });

interface SetSarvamApplicationMappingInput {
  agentConfigId: string;
  applicationId: string;
  reason: string;
}

export const setSarvamApplicationMapping = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: SetSarvamApplicationMappingInput) => {
    if (!input?.agentConfigId) throw new Error("agentConfigId is required");
    if (!input.applicationId) throw new Error("applicationId is required");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const [{ data: before }, { data: app }] = await Promise.all([
      supabaseAdmin
        .from("agent_configs")
        .select("id, organization_id, sarvam_app_id, sarvam_app_version, sarvam_application_id")
        .eq("id", data.agentConfigId)
        .maybeSingle(),
      supabaseAdmin
        .from("sarvam_applications")
        .select("id, employee_type, sarvam_app_id, sarvam_app_version, is_shared")
        .eq("id", data.applicationId)
        .maybeSingle(),
    ]);
    if (!before) throw new Error("Agent not found");
    assertNotProtected(before.organization_id, "mapping a Sarvam application");
    if (!app) throw new Error("Sarvam application not found");
    if (app.is_shared && !sharedSarvamApplicationsEnabled())
      throw new Error(
        "Shared Sarvam applications are not enabled on this server. Use a dedicated application.",
      );

    // The template's trigger copies its app id and version onto the agent.
    const { assertMappingMayChange } = await import("@/lib/sarvam-agent-registration.server");
    const { withOrganizationDeploymentLock } = await import("@/lib/sarvam-deployment-lock.server");
    await withOrganizationDeploymentLock(supabaseAdmin, before.organization_id, async () => {
      await assertMappingMayChange(
        supabaseAdmin,
        before.organization_id,
        app.sarvam_app_id,
        app.sarvam_app_version,
      );
      const { error } = await supabaseAdmin
        .from("agent_configs")
        // The template's employee type becomes the agent's, so the prompt and
        // the Sarvam app's tools describe the same job.
        .update({ sarvam_application_id: app.id, employee_type: app.employee_type })
        .eq("id", data.agentConfigId);
      if (error) {
        if ((error as { code?: string }).code === "23505")
          throw new Error("This Sarvam application is already mapped to a different agent.");
        throw error;
      }
    });

    const { error: linkError } = await supabaseAdmin
      .from("phone_numbers")
      .update({ agent_config_id: data.agentConfigId })
      .eq("organization_id", before.organization_id)
      .is("agent_config_id", null)
      .neq("status", "released");
    if (linkError) throw linkError;

    await writeAudit(admin, {
      action: "SARVAM_APPLICATION_MAPPED",
      entityType: "agent_config",
      entityId: data.agentConfigId,
      organizationId: before.organization_id,
      oldValue: {
        sarvam_application_id: before.sarvam_application_id,
        sarvam_app_id: before.sarvam_app_id,
        sarvam_app_version: before.sarvam_app_version,
      },
      newValue: {
        sarvam_application_id: app.id,
        sarvam_app_id: app.sarvam_app_id,
        sarvam_app_version: app.sarvam_app_version,
        is_shared: app.is_shared,
      },
      reason: data.reason,
    });
    // Existing deployments follow the new mapping (version + result webhook);
    // a failure here never undoes the mapping, it is reported for a retry.
    const { syncAgentDeployments } = await import("@/lib/sarvam-inbound-deployment.server");
    const deploymentSync = await syncAgentDeployments(supabaseAdmin, data.agentConfigId).catch(
      (err: Error) => ({ items: [], error: err.message }),
    );
    return { ok: true as const, deploymentSync };
  });

/* ------------------------------------------------------------------ */
/* 1c. Customer agent brief for authoring a dedicated Sarvam app        */
/* ------------------------------------------------------------------ */

/**
 * Sarvam's production REST API cannot create or configure an agent (only
 * the dashboard and the interactive MCP server can), so a customer's
 * dedicated Sarvam app is authored by an admin. This returns exactly what to
 * author, generated from that customer's own ClickAI data with the same
 * prompt builder ClickAI's own runtime uses: instructions, greeting,
 * languages, voice and the on-start context endpoint. Read-only.
 */
export const getSarvamAgentBrief = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { orgId: string }) => {
    if (!input?.orgId) throw new Error("orgId is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: business } = await supabaseAdmin
      .from("businesses")
      .select("id, name")
      .eq("organization_id", data.orgId)
      .maybeSingle();
    if (!business) throw new Error("This customer has no business profile yet.");
    const { loadSnapshot } = await import("@/lib/agent-service.server");
    const { buildAgentInstructions } = await import("@/lib/agent-instructions");
    const { getEmployeeType } = await import("@/lib/business-types");
    const snapshot = await loadSnapshot(supabaseAdmin, business.id);
    const base = process.env["TELEPHONY_WEBHOOK_BASE_URL"]?.replace(/\/+$/, "") ?? null;
    return {
      businessName: business.name,
      employeeType: getEmployeeType(snapshot.agent.employee_type).label,
      agentName: snapshot.agent.agent_name,
      primaryLanguage: snapshot.agent.primary_language,
      voiceId: snapshot.agent.voice_id,
      greeting: snapshot.agent.greetings[snapshot.agent.primary_language] ?? "",
      instructions: buildAgentInstructions(snapshot),
      clientContextUrl: base ? `${base}/api/public/sarvam/client-context` : null,
      clientContextSecretConfigured: Boolean(process.env["SARVAM_CONTEXT_SECRET"]),
      // HTTP API tools to create on the agent (per-customer bearer credential).
      toolConfiguration: base
        ? (await import("@/lib/sarvam-agent-api.server")).sarvamToolConfiguration(base)
        : null,
    };
  });

/* ------------------------------------------------------------------ */
/* 2. Klyro connection -> Sarvam connection mapping                     */
/* ------------------------------------------------------------------ */

interface RegisterTelephonyConnectionInput {
  orgId: string;
  providerConnectionId: string;
  label?: string;
  reason: string;
}

export const registerTelephonyConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: RegisterTelephonyConnectionInput) => {
    if (!input?.orgId) throw new Error("orgId is required");
    if (!input.providerConnectionId?.trim()) throw new Error("providerConnectionId is required");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    assertNotProtected(data.orgId, "registering a telephony connection");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: org } = await supabaseAdmin
      .from("organizations")
      .select("id")
      .eq("id", data.orgId)
      .maybeSingle();
    if (!org) throw new Error("Client not found");

    // One row per (org, provider) — an admin re-running this for an org
    // that already has a sarvam connection updates it in place rather than
    // accumulating duplicate rows.
    const { data: existing } = await supabaseAdmin
      .from("telephony_connections")
      .select("id, provider_connection_id, label")
      .eq("organization_id", data.orgId)
      .eq("provider", "sarvam")
      .maybeSingle();

    let connectionRowId: string;
    let oldValue: { provider_connection_id: string | null; label: string | null } | null = null;

    if (existing) {
      oldValue = { provider_connection_id: existing.provider_connection_id, label: existing.label };
      const { error } = await supabaseAdmin
        .from("telephony_connections")
        .update({
          provider_connection_id: data.providerConnectionId,
          label: data.label ?? existing.label,
          status: "connected",
        })
        .eq("id", existing.id);
      if (error) {
        if ((error as { code?: string }).code === "23505")
          throw new Error("This Sarvam connection ID is already registered for this customer.");
        throw error;
      }
      connectionRowId = existing.id;
    } else {
      const { data: row, error } = await supabaseAdmin
        .from("telephony_connections")
        .insert({
          organization_id: data.orgId,
          provider: "sarvam",
          provider_connection_id: data.providerConnectionId,
          label: data.label ?? null,
          status: "connected",
        })
        .select("id")
        .single();
      if (error) {
        if ((error as { code?: string }).code === "23505")
          throw new Error("This Sarvam connection ID is already registered for this customer.");
        throw error;
      }
      connectionRowId = row.id;
    }

    // Sarvam numbers assigned before the connection existed get it now (same org only).
    const { error: linkError } = await supabaseAdmin
      .from("phone_numbers")
      .update({ connection_id: connectionRowId })
      .eq("organization_id", data.orgId)
      .eq("provider", "sarvam")
      .is("connection_id", null)
      .neq("status", "released");
    if (linkError) throw linkError;

    await writeAudit(admin, {
      action: "SARVAM_CONNECTION_REGISTERED",
      entityType: "telephony_connection",
      entityId: connectionRowId,
      organizationId: data.orgId,
      oldValue,
      newValue: { provider_connection_id: data.providerConnectionId, label: data.label ?? null },
      reason: data.reason,
    });

    return { ok: true as const, connectionId: connectionRowId };
  });

/* ------------------------------------------------------------------ */
/* 3. Sarvam inbound deployment creation                                */
/* ------------------------------------------------------------------ */

interface CreateSarvamInboundDeploymentInput {
  phoneNumberIds: string[];
  name: string;
  reason: string;
}

/**
 * Validates and attempts to create a Sarvam inbound deployment for one or
 * more Klyro phone numbers. The validation, tenant-safety checks, and the
 * actual Sarvam API call all live in createInboundDeploymentForNumbers
 * (sarvam-inbound-deployment.server.ts) — the automatic provisioning
 * orchestrator calls that exact same function, so this admin path and the
 * automatic path can never drift apart. This handler's own job is just the
 * admin gate and the audit record. Does not fake success: no audit record
 * is written unless the shared function's Sarvam call actually succeeded
 * (see SarvamTelephonyAdapter.createInboundDeployment's doc for that call's
 * verification status).
 */
/** The Sarvam deployment ids recorded on this organization's own numbers. */
async function organizationDeploymentIds(
  supabaseAdmin: SupabaseClient<Database>,
  orgId: string,
): Promise<string[]> {
  const { data } = await supabaseAdmin
    .from("phone_numbers")
    .select("provider_deployment_id")
    .eq("organization_id", orgId)
    .eq("provider", "sarvam")
    .not("provider_deployment_id", "is", null);
  return [...new Set((data ?? []).map((n) => n.provider_deployment_id as string))];
}

async function requireSarvamAdapter(): Promise<SarvamTelephonyAdapter> {
  const adapter = getTelephonyAdapter("sarvam");
  if (!adapter || !(adapter instanceof SarvamTelephonyAdapter))
    throw new Error("Sarvam is not connected. Configure SARVAM_API_KEY first.");
  return adapter;
}

/** This customer's Sarvam deployments, read live from Sarvam (read-only). */
export const getSarvamDeployments = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { orgId: string }) => {
    if (!input?.orgId) throw new Error("orgId is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "customers.read");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const ids = await organizationDeploymentIds(supabaseAdmin, data.orgId);
    if (ids.length === 0) return { deployments: [] };
    const adapter = await requireSarvamAdapter();
    const deployments = await Promise.all(
      ids.map(async (id) => {
        try {
          return { ok: true as const, ...(await adapter.getDeployment(id)) };
        } catch (err) {
          return { ok: false as const, deploymentId: id, error: (err as Error).message };
        }
      }),
    );
    return { deployments };
  });

interface SetSarvamDeploymentStatusInput {
  orgId: string;
  deploymentId: string;
  action: "pause" | "resume";
  reason: string;
}

/** Pause or resume inbound calls on one of this customer's own deployments. */
export const setSarvamDeploymentStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: SetSarvamDeploymentStatusInput) => {
    if (!input?.orgId || !input.deploymentId)
      throw new Error("orgId and deploymentId are required");
    if (input.action !== "pause" && input.action !== "resume")
      throw new Error('action must be "pause" or "resume"');
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { setCustomerDeploymentStatus } = await import("@/lib/sarvam-inbound-deployment.server");
    const after = await setCustomerDeploymentStatus(supabaseAdmin, {
      organizationId: data.orgId,
      deploymentId: data.deploymentId,
      action: data.action,
    });
    await writeAudit(admin, {
      action: data.action === "pause" ? "SARVAM_DEPLOYMENT_PAUSED" : "SARVAM_DEPLOYMENT_RESUMED",
      entityType: "sarvam_deployment",
      entityId: data.deploymentId,
      organizationId: data.orgId,
      newValue: { status: after.status, warning: after.warning },
      reason: data.reason,
    });
    return { status: after.status, warning: after.warning };
  });

/** Brings this customer's deployments in line with its agent's mapping (version, webhook). */
export const syncSarvamDeployments = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { orgId: string; reason: string }) => {
    if (!input?.orgId) throw new Error("orgId is required");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: agent } = await supabaseAdmin
      .from("agent_configs")
      .select("id")
      .eq("organization_id", data.orgId)
      .maybeSingle();
    if (!agent) throw new Error("This customer has no agent.");
    const { syncAgentDeployments } = await import("@/lib/sarvam-inbound-deployment.server");
    const result = await syncAgentDeployments(supabaseAdmin, agent.id);
    await writeAudit(admin, {
      action: "SARVAM_DEPLOYMENTS_SYNCED",
      entityType: "agent_config",
      entityId: agent.id,
      organizationId: data.orgId,
      newValue: result as unknown as Json,
      reason: data.reason,
    });
    return result;
  });

export const createSarvamInboundDeployment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: CreateSarvamInboundDeploymentInput) => {
    if (!input?.phoneNumberIds?.length) throw new Error("At least one phoneNumberId is required");
    if (!input.name?.trim()) throw new Error("name is required");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const result = await createInboundDeploymentForNumbers(supabaseAdmin, {
      phoneNumberIds: data.phoneNumberIds,
      name: data.name,
    });

    await writeAudit(admin, {
      action: "SARVAM_DEPLOYMENT_CREATED",
      entityType: "phone_number",
      entityId: data.phoneNumberIds[0] ?? null,
      organizationId: result.organizationId,
      newValue: {
        deployment_id: result.deploymentId,
        phone_number_ids: data.phoneNumberIds,
      },
      reason: data.reason,
    });

    return { ok: true as const, deploymentId: result.deploymentId };
  });

/* ------------------------------------------------------------------ */
/* 4. Sarvam inbound deployment update                                  */
/* ------------------------------------------------------------------ */

interface UpdateSarvamInboundDeploymentInput {
  /** The Klyro phone numbers already sharing the deployment being updated — identifies it. */
  phoneNumberIds: string[];
  name?: string;
  description?: string;
  reason: string;
}

/**
 * Updates an existing Sarvam inbound deployment's name/description. The
 * deployment being updated is derived server-side from the phone numbers
 * that already carry its provider_deployment_id — never taken as a raw ID
 * from client input — so tenant ownership falls out of the same
 * organization/consistency checks used by createSarvamInboundDeployment.
 * Membership (which numbers belong to the deployment) is not changed here —
 * out of scope for this phase, same as campaigns having no UI yet.
 */
export const updateSarvamInboundDeployment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: UpdateSarvamInboundDeploymentInput) => {
    if (!input?.phoneNumberIds?.length) throw new Error("At least one phoneNumberId is required");
    if (!input.name?.trim() && !input.description?.trim())
      throw new Error("At least one of name or description must be provided");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: numbers, error: numbersError } = await supabaseAdmin
      .from("phone_numbers")
      .select("id, organization_id, provider_deployment_id")
      .in("id", data.phoneNumberIds);
    if (numbersError) throw numbersError;
    if (!numbers || numbers.length !== data.phoneNumberIds.length)
      throw new Error("One or more phone numbers were not found.");

    const orgIds = new Set(numbers.map((n) => n.organization_id));
    if (orgIds.size > 1)
      throw new Error("All phone numbers in one deployment must belong to the same organization.");
    const deploymentIds = new Set(numbers.map((n) => n.provider_deployment_id));
    if (deploymentIds.size > 1 || numbers.some((n) => !n.provider_deployment_id))
      throw new Error("These phone numbers do not all share the same existing Sarvam deployment.");

    const organizationId = numbers[0]!.organization_id;
    assertNotProtected(organizationId, "changing a deployment");
    const deploymentId = numbers[0]!.provider_deployment_id!;

    const adapter = getTelephonyAdapter("sarvam");
    if (!adapter) throw new Error("Sarvam is not connected. Configure SARVAM_API_KEY first.");
    if (!(adapter instanceof SarvamTelephonyAdapter))
      throw new Error("Unexpected adapter type for provider 'sarvam'.");

    // Real HTTP PATCH request — see SarvamTelephonyAdapter
    // .updateInboundDeployment's doc comment for its verification status.
    const updated = await adapter.updateInboundDeployment(deploymentId, {
      name: data.name?.trim() || undefined,
      description: data.description?.trim() || undefined,
    });

    await writeAudit(admin, {
      action: "SARVAM_DEPLOYMENT_UPDATED",
      entityType: "phone_number",
      entityId: data.phoneNumberIds[0] ?? null,
      organizationId,
      newValue: {
        deployment_id: updated.deploymentId,
        name: data.name,
        description: data.description,
      },
      reason: data.reason,
    });

    return { ok: true as const, deploymentId: updated.deploymentId };
  });

/* ------------------------------------------------------------------ */
/* 5. Sarvam campaigns — adapter/server boundary only (no UI this phase) */
/* ------------------------------------------------------------------ */

/**
 * Campaigns are a Sarvam org/workspace-wide concept with no Klyro-side
 * table or per-customer ownership model yet (out of scope for this phase —
 * "implement only the provider adapter/server boundary"), so these three
 * functions are platform-admin-gated only, with no per-organization tenant
 * check to perform (there is no Klyro-owned campaign record to check
 * ownership against). Every call is a real HTTP request against Sarvam's
 * documented campaigns endpoints — see SarvamTelephonyAdapter's doc comment
 * for verification status.
 */
export const listSarvamCampaigns = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertPlatformAdmin(context.supabase, context.userId);
    const adapter = getTelephonyAdapter("sarvam");
    if (!adapter) throw new Error("Sarvam is not connected. Configure SARVAM_API_KEY first.");
    if (!(adapter instanceof SarvamTelephonyAdapter))
      throw new Error("Unexpected adapter type for provider 'sarvam'.");
    const campaigns = await adapter.listCampaigns();
    return {
      campaigns: campaigns.map((c) => ({ campaignId: c.campaignId, raw: toJson(c.raw) })),
    };
  });

interface GetSarvamCampaignInput {
  campaignId: string;
}

export const getSarvamCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: GetSarvamCampaignInput) => {
    if (!input?.campaignId?.trim()) throw new Error("campaignId is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    await assertPlatformAdmin(context.supabase, context.userId);
    const adapter = getTelephonyAdapter("sarvam");
    if (!adapter) throw new Error("Sarvam is not connected. Configure SARVAM_API_KEY first.");
    if (!(adapter instanceof SarvamTelephonyAdapter))
      throw new Error("Unexpected adapter type for provider 'sarvam'.");
    const campaign = await adapter.getCampaign(data.campaignId);
    return { campaignId: campaign.campaignId, raw: toJson(campaign.raw) };
  });

interface UpdateSarvamCampaignInput {
  campaignId: string;
  name?: string;
  status?: string;
  reason: string;
}

export const updateSarvamCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: UpdateSarvamCampaignInput) => {
    if (!input?.campaignId?.trim()) throw new Error("campaignId is required");
    if (!input.name?.trim() && !input.status?.trim())
      throw new Error("At least one of name or status must be provided");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { changeSarvamCampaign } = await import("@/lib/sarvam-outbound-mode.server");
    // Every attempt is audited, refusals and errors too (never provider error text). A campaign
    // that may still be dialling has its own action, so that it can be found and followed up.
    const audit = (organizationId: string | null, outcome: string) =>
      writeAudit(admin, {
        action:
          outcome === "updated"
            ? "SARVAM_CAMPAIGN_UPDATED"
            : outcome === "stop_unconfirmed"
              ? "SARVAM_CAMPAIGN_STOP_UNCONFIRMED"
              : "SARVAM_CAMPAIGN_UPDATE_REFUSED",
        entityType: "sarvam_campaign",
        entityId: data.campaignId,
        organizationId,
        newValue: { name: data.name ?? null, status: data.status ?? null, outcome },
        reason: data.reason,
      });

    const adapter = getTelephonyAdapter("sarvam");
    if (!adapter || !(adapter instanceof SarvamTelephonyAdapter)) {
      await audit(null, "refused_sarvam_not_connected");
      throw new Error("Sarvam is not connected. Configure SARVAM_API_KEY first.");
    }

    // Starting and resuming are refused (Sarvam-paced campaigns are disabled); a stop must be
    // confirmed by Sarvam.
    const result = await changeSarvamCampaign(supabaseAdmin, adapter, {
      providerCampaignId: data.campaignId,
      name: data.name,
      status: data.status,
    }).catch(async (err: Error) => {
      await audit(null, "error");
      throw err;
    });
    await audit(result.organizationId, result.outcome);
    if (result.outcome !== "updated")
      throw new Error(result.message ?? "The Sarvam campaign was not changed.");

    return { ok: true as const, campaignId: data.campaignId.trim() };
  });

/* ------------------------------------------------------------------ */
/* 6. Provider connectivity + single-target live tests                  */
/* ------------------------------------------------------------------ */

export interface SarvamConnectivityTestResult {
  env: ReturnType<typeof validateSarvamEnv>;
  outboundProbe: {
    attempted: boolean;
    ok: boolean;
    status: number | null;
    message: string | null;
  };
}

/**
 * Read-only "is Sarvam actually reachable" check for the admin Settings
 * page. Never places a call or creates a deployment — the only network
 * request it ever makes is listCampaigns(), a real, already-implemented
 * GET request (see sarvam-provider.server.ts's listCampaigns / the
 * verified scheduling/v1/.../campaigns endpoint) that is inherently
 * read-only and side-effect-free, using the OUTBOUND key + org/workspace
 * scope.
 *
 * The inbound key's liveness is NOT independently verified here: no
 * confirmed read-only inbound-management endpoint exists to probe with
 * (see the module doc's "Sarvam app/agent creation... no public API was
 * found" note) — inventing one would violate the "do not invent
 * endpoints" instruction. Only its *presence* is checked (via
 * validateSarvamEnv). The inbound key's actual validity against Sarvam is
 * exercised for real by testSarvamInboundDeployment below, which is the
 * honest way to test it: by doing the one real thing that key is for.
 *
 * Naturally runs as a no-op probe everywhere the required env vars are
 * unset (any non-production environment among them) — there is no
 * separate "is this deployed" flag to invent; env-var presence already is
 * that signal here.
 */
interface InspectSarvamAgentInput {
  appId: string;
  appVersion?: number | undefined;
  agentPhoneNumber?: string | undefined;
}

type ProbeResult<T> =
  { ok: true; value: T } | { ok: false; status: number | null; message: string };

async function probe<T>(fn: () => Promise<T>): Promise<ProbeResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return {
      ok: false,
      status: err instanceof TelephonyAdapterError ? err.status : null,
      message: (err as Error).message,
    };
  }
}

/**
 * Read-only check of a Sarvam agent before it is mapped or called: whether
 * Sarvam's analytics recognizes the agent ID, which deployments use it (app
 * version, numbers, direction, status), and whether the agent's phone number
 * is already in a deployment. Only documented GET endpoints; nothing in
 * Sarvam changes. Instant outbound needs no deployment, so "no deployment"
 * is not a failure. Sarvam has no public API that lists an agent's committed
 * versions or a workspace's connections.
 */
export const inspectSarvamAgent = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: InspectSarvamAgentInput) => {
    if (!input?.appId?.trim()) throw new Error("appId is required");
    if (
      input.appVersion !== undefined &&
      (!Number.isInteger(input.appVersion) || input.appVersion < 1)
    )
      throw new Error("appVersion must be a positive integer");
    const agentPhoneNumber = input.agentPhoneNumber?.trim()
      ? normalizeCustomerPhone(input.agentPhoneNumber.trim(), null)
      : undefined;
    if (input.agentPhoneNumber?.trim() && !agentPhoneNumber)
      throw new Error("agentPhoneNumber must include its country code, e.g. +91…");
    return {
      appId: input.appId.trim(),
      appVersion: input.appVersion,
      agentPhoneNumber: agentPhoneNumber ?? undefined,
    };
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "agents.write");
    const adapter = getTelephonyAdapter("sarvam");
    if (!adapter || !(adapter instanceof SarvamTelephonyAdapter))
      throw new Error("Sarvam is not connected. Configure SARVAM_API_KEY first.");

    const until = new Date();
    const since = new Date(until.getTime() - 90 * 24 * 60 * 60 * 1000);
    const [interactions, byApp, byNumber] = await Promise.all([
      probe(() => adapter.countAgentInteractions(data.appId, since, until)),
      probe(() => adapter.listDeployments(data.appId)),
      data.agentPhoneNumber
        ? probe(() => adapter.listDeployments(data.agentPhoneNumber!))
        : Promise.resolve(null),
    ]);
    const appDeployments = byApp.ok ? byApp.value.filter((d) => d.appId === data.appId) : [];
    const numberDeployments =
      byNumber && byNumber.ok && data.agentPhoneNumber
        ? byNumber.value.filter((d) =>
            d.phoneNumbers.some((n) => normalizeCustomerPhone(n, null) === data.agentPhoneNumber),
          )
        : [];

    const result = {
      appId: data.appId,
      // Proven only by evidence: a deployment or a past call under this ID. An
      // empty result may just be a new agent; a 404 means Sarvam doesn't know it.
      agentRecognized:
        appDeployments.length > 0 || (interactions.ok && interactions.value > 0)
          ? true
          : !interactions.ok && interactions.status === 404
            ? false
            : null,
      interactionsLast90Days: interactions.ok ? interactions.value : null,
      interactionsError: interactions.ok
        ? null
        : `${interactions.status ?? "?"}: ${interactions.message}`,
      deploymentsError: byApp.ok ? null : `${byApp.status ?? "?"}: ${byApp.message}`,
      appDeployments,
      versionDeployed:
        data.appVersion === undefined
          ? null
          : appDeployments.some((d) => d.appVersion === data.appVersion),
      numberDeployments,
      numberDeploymentsError:
        byNumber && !byNumber.ok ? `${byNumber.status ?? "?"}: ${byNumber.message}` : null,
    };

    await writeAudit(admin, {
      action: "SARVAM_AGENT_INSPECTED",
      entityType: "platform",
      entityId: null,
      organizationId: null,
      newValue: {
        app_id: data.appId,
        app_version: data.appVersion ?? null,
        agent_recognized: result.agentRecognized,
        deployments: appDeployments.length,
      },
      reason: "Read-only Sarvam agent check",
    });
    return result;
  });

export const testSarvamConnectivity = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<SarvamConnectivityTestResult> => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "customers.read");

    const env = validateSarvamEnv();
    const result: SarvamConnectivityTestResult = {
      env,
      outboundProbe: { attempted: false, ok: false, status: null, message: null },
    };

    if (env.outboundApiKeyPresent && env.orgIdPresent && env.workspaceIdPresent) {
      result.outboundProbe.attempted = true;
      const adapter = getTelephonyAdapter("sarvam");
      try {
        if (!adapter || !(adapter instanceof SarvamTelephonyAdapter))
          throw new Error("Sarvam adapter is not available.");
        const campaigns = await adapter.listCampaigns();
        result.outboundProbe.ok = true;
        result.outboundProbe.status = 200;
        result.outboundProbe.message = `Authenticated — ${campaigns.length} campaign(s) visible to this org/workspace.`;
      } catch (err) {
        // TelephonyAdapterError messages are constructed to never include
        // the API key or request headers (see sarvam-api-client.server.ts's
        // mapErrorResponse) — safe to surface as-is to an admin.
        result.outboundProbe.ok = false;
        result.outboundProbe.status = err instanceof TelephonyAdapterError ? err.status : null;
        result.outboundProbe.message = (err as Error).message;
      }
    }

    await writeAudit(admin, {
      action: "SARVAM_CONNECTIVITY_TEST",
      entityType: "platform",
      entityId: null,
      organizationId: null,
      newValue: result as unknown as Json,
      reason: "Provider connectivity test",
    });

    return result;
  });

/**
 * Verifies a phone number's organization is restricted to a demo/test
 * account before any live-test action below is allowed to touch it —
 * reuses the existing businesses.is_demo flag (already used for demo
 * data seeding) rather than inventing a new "is_test" column. Throws with
 * a clear, actionable message when the target isn't a demo org.
 */
async function assertDemoOrganization(
  supabaseAdmin: SupabaseClient<Database>,
  organizationId: string,
): Promise<void> {
  const { data: business } = await supabaseAdmin
    .from("businesses")
    .select("is_demo")
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (!business?.is_demo) {
    throw new Error(
      "Live provider tests are restricted to a demo/test organization (businesses.is_demo must be true). " +
        "Mark a dedicated test organization's business record as demo before running this.",
    );
  }
}

interface TestSarvamInboundDeploymentInput {
  phoneNumberId: string;
  confirmTest: boolean;
  reason: string;
}

/**
 * One-number, explicitly-confirmed live test of real inbound deployment
 * creation — calls the exact same createInboundDeploymentForNumbers the
 * automatic orchestrator and the regular admin action use (Task #92), so
 * this test proves the real path works, not a parallel one. Restricted to
 * a single phoneNumberId (never an array/bulk input) belonging to a
 * businesses.is_demo organization, and requires confirmTest: true as a
 * second, explicit safety gate beyond the usual admin authorization.
 */
export const testSarvamInboundDeployment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: TestSarvamInboundDeploymentInput) => {
    if (!input?.phoneNumberId) throw new Error("phoneNumberId is required");
    if (input.confirmTest !== true)
      throw new Error("This creates a real Sarvam deployment — explicit confirmation is required.");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: numberRow } = await supabaseAdmin
      .from("phone_numbers")
      .select("id, organization_id")
      .eq("id", data.phoneNumberId)
      .maybeSingle();
    if (!numberRow) throw new Error("Phone number not found.");
    if (!numberRow.organization_id)
      throw new Error("This phone number has no organization assigned.");
    await assertDemoOrganization(supabaseAdmin, numberRow.organization_id);

    const result = await createInboundDeploymentForNumbers(supabaseAdmin, {
      phoneNumberIds: [data.phoneNumberId],
      name: `Klyro TEST deployment — ${new Date().toISOString()}`,
    });

    await writeAudit(admin, {
      action: "SARVAM_TEST_INBOUND_DEPLOYMENT",
      entityType: "phone_number",
      entityId: data.phoneNumberId,
      organizationId: result.organizationId,
      newValue: { deploymentId: result.deploymentId },
      reason: data.reason,
    });

    return result;
  });

interface TestSarvamOutboundCallInput {
  phoneNumberId: string;
  toE164: string;
  confirmTest: boolean;
  reason: string;
}

/**
 * One-call, explicitly-confirmed live test of real outbound dialing —
 * calls the exact same sendSarvamInstantOutboundCall the customer-facing
 * path uses. Restricted to a single destination number belonging to a
 * businesses.is_demo organization's phone number, and requires
 * confirmTest: true. The admin is responsible for entering only a real
 * test number they control — this function has no separate "test contact
 * registry" to invent, and never accepts more than one destination.
 */
export const testSarvamOutboundCall = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: TestSarvamOutboundCallInput) => {
    if (!input?.phoneNumberId) throw new Error("phoneNumberId is required");
    // Canonical E.164 (phone-number.ts): the exact string stored and reserved.
    // No country is assumed here, so the number must include its country code.
    const toE164 = normalizeCustomerPhone(input.toE164, null);
    if (!toE164) throw new Error(INVALID_DESTINATION_MESSAGE);
    if (input.confirmTest !== true)
      throw new Error("This places a real outbound call — explicit confirmation is required.");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return { ...input, toE164 };
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: numberRow } = await supabaseAdmin
      .from("phone_numbers")
      .select("id, organization_id")
      .eq("id", data.phoneNumberId)
      .maybeSingle();
    if (!numberRow) throw new Error("Phone number not found.");
    if (!numberRow.organization_id)
      throw new Error("This phone number has no organization assigned.");
    await assertDemoOrganization(supabaseAdmin, numberRow.organization_id);

    const result = await sendSarvamInstantOutboundCall(supabaseAdmin, {
      phoneNumberId: data.phoneNumberId,
      toE164: data.toE164,
    });

    await writeAudit(admin, {
      action: "SARVAM_TEST_OUTBOUND_CALL",
      entityType: "call_log",
      entityId: result.callId,
      organizationId: numberRow.organization_id,
      newValue: {
        toE164: data.toE164,
        interactionId: result.interactionId,
        outcome: result.outcome,
      },
      reason: data.reason,
    });

    return result;
  });

export interface ResolveUnknownSarvamCallInput {
  callId: string;
  resolution: "not_placed" | "placed";
  outcome?: "completed" | "no_answer" | "busy" | "failed";
  durationSeconds?: number;
  attemptId?: string;
  /** Required by the resolver for an `initiated` call (it may still be active). */
  confirmedCheckedInSarvam?: boolean;
  reason: string;
}

/**
 * Operator resolution for a Sarvam outbound call stuck in outcome_unknown
 * (or initiated with an attempt id but no webhook) — see
 * sarvam-call-resolution.server.ts. Platform admins only, always audited.
 * "placed" reuses the shared telephony pipeline (telephony-event-processing.server.ts),
 * so billing and campaign rules are exactly those of a real webhook.
 */
export const resolveUnknownSarvamCall = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: ResolveUnknownSarvamCallInput) => {
    if (!input?.callId) throw new Error("callId is required");
    if (input.resolution !== "not_placed" && input.resolution !== "placed")
      throw new Error("Choose whether the call was placed");
    if (
      input.resolution === "placed" &&
      !["completed", "no_answer", "busy", "failed"].includes(input.outcome ?? "")
    )
      throw new Error("Choose the call's outcome");
    if (
      input.durationSeconds !== undefined &&
      (!Number.isInteger(input.durationSeconds) || input.durationSeconds < 0)
    )
      throw new Error("Duration must be a whole number of seconds");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { resolveUnknownSarvamCall: resolve } =
      await import("@/lib/sarvam-call-resolution.server");

    const result = await resolve(supabaseAdmin, {
      callId: data.callId,
      resolution: data.resolution,
      outcome: data.outcome,
      durationSeconds: data.durationSeconds,
      attemptId: data.attemptId?.trim() || undefined,
      confirmedCheckedInSarvam: data.confirmedCheckedInSarvam === true,
      resolvedBy: admin.userId,
    });

    await writeAudit(admin, {
      action: "SARVAM_CALL_OUTCOME_RESOLVED",
      entityType: "call_log",
      entityId: data.callId,
      organizationId: result.organizationId,
      oldValue: { status: result.previous.status, failureReason: result.previous.failureReason },
      newValue: {
        resolution: data.resolution,
        status: result.status,
        durationSeconds: data.durationSeconds ?? null,
        attemptId: data.attemptId ?? null,
        confirmedCheckedInSarvam: data.confirmedCheckedInSarvam === true,
        finalization: result.finalization,
      },
      reason: data.reason,
    });
    return { status: result.status, finalization: result.finalization };
  });

/**
 * Re-runs finalization (billing + campaign outcome) for a Sarvam outbound
 * call whose finalization is pending or failed — the manual recovery in this
 * phase, since nothing retries automatically. Safe to repeat: every step is
 * exactly-once in the database (call-finalization.server.ts). Platform admins
 * only, always audited.
 */
export const retrySarvamCallFinalization = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { callId: string; reason: string }) => {
    if (!input?.callId) throw new Error("callId is required");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: call } = await supabaseAdmin
      .from("call_logs")
      .select("id, organization_id, provider, direction, finalization_state")
      .eq("id", data.callId)
      .maybeSingle();
    if (!call || call.provider !== "sarvam" || call.direction !== "outbound")
      throw new Error("Sarvam outbound call not found.");
    if (call.finalization_state !== "pending" && call.finalization_state !== "failed")
      throw new Error(
        `This call doesn't need finalizing (state: ${call.finalization_state ?? "none"}).`,
      );

    const { finalizeTerminalCall } = await import("@/lib/telephony/call-finalization.server");
    const result = await finalizeTerminalCall(supabaseAdmin, call.id);

    await writeAudit(admin, {
      action: "SARVAM_CALL_FINALIZATION_RETRIED",
      entityType: "call_log",
      entityId: call.id,
      organizationId: call.organization_id,
      oldValue: { finalizationState: call.finalization_state },
      newValue: result,
      reason: data.reason,
    });
    if (result.state === "skipped")
      throw new Error("Another finalization of this call is in progress. Try again in 2 minutes.");
    return result;
  });

/**
 * Operator review of a start failure a late provider report contradicted
 * (start-failure-review.server.ts): confirm the call happened, confirm it did
 * not (optionally releasing a campaign contact to its retry policy), or leave
 * it unresolved. Never bills or dials. Platform admins only, always audited.
 */
export const reviewSarvamStartFailure = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: { callId: string; decision: string; allowRetry?: boolean; reason: string }) => {
      if (!input?.callId) throw new Error("callId is required");
      if (!(START_FAILURE_DECISIONS as readonly string[]).includes(input.decision))
        throw new Error("Choose what happened to this call.");
      if (!input.reason?.trim()) throw new Error("A reason is required");
      return {
        callId: input.callId,
        decision: input.decision as StartFailureDecision,
        allowRetry: input.allowRetry === true,
        reason: input.reason.trim(),
      };
    },
  )
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { reviewContradictedStartFailure } = await import("@/lib/start-failure-review.server");
    const result = await reviewContradictedStartFailure(supabaseAdmin, {
      ...data,
      reviewedBy: admin.userId,
    });
    // A repeat of a decision already made changes nothing and is not audited again.
    if (!result.duplicate)
      await writeAudit(admin, {
        action: "SARVAM_START_FAILURE_REVIEWED",
        entityType: "call_log",
        entityId: data.callId,
        organizationId: result.organizationId,
        newValue: {
          decision: data.decision,
          allowRetry: data.allowRetry,
          contactStatus: result.contact,
        },
        reason: data.reason,
      });
    return {
      decision: result.applied?.decision ?? "unresolved",
      duplicate: result.duplicate,
      contactStatus: result.contact,
    };
  });

/**
 * Operator verification of a connected Sarvam outbound call whose duration
 * was unknown (billing hold, F3): the operator enters the duration they
 * verified in Sarvam, and the call is billed once, capped at its admission
 * reservation (call-finalization.server.ts verifyCallDuration). Platform
 * admins only, always audited. Nothing is billed without a verified duration.
 */
export const verifySarvamCallDuration = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { callId: string; durationSeconds: number; reason: string }) => {
    if (!input?.callId) throw new Error("callId is required");
    if (
      !Number.isInteger(input.durationSeconds) ||
      input.durationSeconds < 1 ||
      input.durationSeconds > 86400
    )
      throw new Error("Enter the verified duration in whole seconds (at least 1).");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: call } = await supabaseAdmin
      .from("call_logs")
      .select("id, organization_id, provider, direction, billing_hold")
      .eq("id", data.callId)
      .maybeSingle();
    if (!call || call.provider !== "sarvam" || call.direction !== "outbound")
      throw new Error("Sarvam outbound call not found.");
    if (!call.billing_hold) throw new Error("This call's billing is not on hold.");

    const { verifyCallDuration } = await import("@/lib/telephony/call-finalization.server");
    const result = await verifyCallDuration(supabaseAdmin, call.id, data.durationSeconds);
    if (result.result === "not_on_hold")
      throw new Error("This call's duration was already verified. Reload to see it.");

    await writeAudit(admin, {
      action: "SARVAM_CALL_DURATION_VERIFIED",
      entityType: "call_log",
      entityId: call.id,
      organizationId: call.organization_id,
      oldValue: { billingHold: call.billing_hold },
      newValue: { durationSeconds: data.durationSeconds, finalization: result.finalization },
      reason: data.reason,
    });
    return result;
  });

/* ------------------------------------------------------------------ */
/* Admin-initiated production outbound call                            */
/* ------------------------------------------------------------------ */

export interface PlaceAdminSarvamOutboundCallInput {
  orgId: string;
  phoneNumberId: string;
  toE164: string;
  /** Why the call is made; reaches the agent as campaign_objective (sanitized and capped there). */
  objective?: string | undefined;
  /** Must be true: the admin explicitly approved dialling this one number. */
  confirmCall: boolean;
  reason: string;
  /** One per approval: a repeat of the same request returns the same call, never a second one. */
  idempotencyKey: string;
}

/**
 * One real outbound call placed by a platform admin on a customer's behalf.
 * Unlike testSarvamOutboundCall (demo orgs only) this applies the customer's
 * full production gates — number ownership, entitlement/lock, active number
 * with outbound enabled, wallet balance — via placeSarvamCallForOrganization,
 * then the shared sendSarvamInstantOutboundCall (no second calling engine).
 * Billed to the customer's wallet by the normal finalization path. One
 * destination per request, never retried, always audited.
 */
export const placeAdminSarvamOutboundCall = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: PlaceAdminSarvamOutboundCallInput) => {
    if (!input?.orgId) throw new Error("orgId is required");
    if (!input.phoneNumberId) throw new Error("phoneNumberId is required");
    const toE164 = normalizeCustomerPhone(input.toE164, null);
    if (!toE164) throw new Error(INVALID_DESTINATION_MESSAGE);
    if (input.confirmCall !== true)
      throw new Error("This places a real, billed call — explicit confirmation is required.");
    if (!input.reason?.trim()) throw new Error("A reason is required");
    if (
      typeof input.idempotencyKey !== "string" ||
      !IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey)
    )
      throw new Error("This request is missing a valid request id. Reload the page and try again.");
    return { ...input, toE164 };
  })
  .handler(async ({ data, context }) => {
    const admin = await assertPlatformAdmin(context.supabase, context.userId, "numbers.write");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const audit = (entityId: string | null, outcome: string) =>
      writeAudit(admin, {
        action: "SARVAM_ADMIN_OUTBOUND_CALL",
        entityType: "call_log",
        entityId,
        organizationId: data.orgId,
        newValue: { phoneNumberId: data.phoneNumberId, toE164: data.toE164, outcome },
        reason: data.reason,
      });

    let result;
    try {
      result = await placeSarvamCallForOrganization(supabaseAdmin, {
        orgId: data.orgId,
        phoneNumberId: data.phoneNumberId,
        toE164: data.toE164,
        objective: typeof data.objective === "string" ? data.objective : undefined,
        idempotencyKey: data.idempotencyKey,
      });
    } catch (err) {
      // Refused or rejected attempts are audited too: who tried to call whom.
      await audit(null, `error: ${(err as Error).message}`);
      throw err;
    }
    await audit(result.callId, result.outcome);
    return { callId: result.callId, outcome: result.outcome };
  });

/**
 * Read-only preview of the customer-level gates a call must pass (phone
 * entitlement, wallet balance), so the dashboard checklist never says
 * "ready" for a customer whose calls would be refused. Also reports whether
 * the BYPASS_BILLING_GATES testing bypass is on, which makes the entitlement
 * gate pass for everyone. The real call re-checks everything server-side.
 */
export const getSarvamOutboundGates = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { orgId: string }) => {
    if (!input?.orgId) throw new Error("orgId is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "customers.read");
    const { checkFeatureAccess } = await import("@/lib/feature-gate.server");
    const { walletCanAffordOutbound } = await import("@/lib/telephony-guard.server");
    const [phone, walletOk] = await Promise.all([
      checkFeatureAccess(data.orgId, "phone"),
      walletCanAffordOutbound(data.orgId),
    ]);
    return {
      phoneAllowed: phone.allowed,
      phoneReason: phone.reason,
      walletOk,
      billingGatesBypassed: process.env["BYPASS_BILLING_GATES"] === "true",
    };
  });

/** One call's full monitoring record (status, billing, finalization, webhooks, transcript). Read-only. */
export const getAdminCallDetail = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { callId: string }) => {
    if (!input?.callId) throw new Error("callId is required");
    return input;
  })
  .handler(async ({ data, context }) => {
    await assertPlatformAdmin(context.supabase, context.userId, "billing.read");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    return loadCallDetail(supabaseAdmin, data.callId);
  });
