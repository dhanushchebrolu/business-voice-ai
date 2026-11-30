import { assertNotProtected } from "./protected-customers.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  customerClosedForCalls,
  OUTBOUND_CUSTOMER_CLOSED_MESSAGE,
  OUTBOUND_DISABLED_MESSAGE,
  OUTBOUND_EMERGENCY_STOP_MESSAGE,
  outboundCallingDisabled,
  outboundEmergencyStopActive,
} from "./outbound-eligibility.server.ts";
import { holdOf } from "./number-line-state.ts";
import { TelephonyAdapterError } from "./telephony/adapter.ts";
import {
  isStoppingCampaignStatus,
  SARVAM_CAMPAIGN_DISABLED_MESSAGE,
} from "./telephony/sarvam-api-client.server.ts";
import type { SarvamTelephonyAdapter } from "./telephony/sarvam-provider.server.ts";
import { OUTBOUND_MAX_CALL_SECONDS_CAP, OUTBOUND_TEXT_LIMITS } from "./agent-roles.ts";
import { preserveOutboundConfirmation, type Actor } from "./agent-recovery.server.ts";
import { toolAuthStatus } from "./tool-auth-checkpoint.server.ts";

/**
 * Every customer has two Sarvam agents (agent-roles.ts): the inbound agent
 * answers the customer's number; the OUTBOUND agent, registered separately
 * (agent_configs.sarvam_outbound_app_id/_version), is the only one ClickAI
 * dials. outboundAgentTarget() is the one place that picks it, and there is
 * no fallback to the inbound agent. The direction is still set explicitly
 * for every outbound call:
 *
 *   - ClickAI passes call_direction = "outbound", its own call id and the
 *     campaign objective/instructions as agent variables, and overrides the
 *     opening line (app_config.agent_variables and
 *     app_config.app_overrides.initial_bot_message, both in Sarvam's
 *     instant-outbound API reference).
 *   - Inbound calls come through the deployment and pass nothing, so the
 *     agent's declared default call_direction ("inbound") applies. Stored
 *     campaign data never switches an inbound call to outbound.
 *
 * Sarvam drops variables an agent does not declare, so only an outbound agent
 * version confirmed after a supervised call is dialled:
 * agent_configs.sarvam_outbound_ready_app_id/_version must equal the
 * registered outbound agent. See OUTBOUND_AGENT_VARIABLES for what it declares.
 */

type Admin = SupabaseClient<Database>;

export const OUTBOUND_NOT_READY_MESSAGE =
  "This customer's outbound Sarvam agent has not been registered and confirmed for outbound calls yet.";

/** Variables the customer's agent declares for outbound calls (template requirement). */
export const OUTBOUND_AGENT_VARIABLES = {
  /** Declared default "inbound"; not agent-updatable; never saved from a tool reply. */
  call_direction: "inbound | outbound",
  /** ClickAI call_logs id of this outbound call; empty on inbound calls. */
  clickai_call_id: "string",
  campaign_objective: "string, why this call is being made",
  campaign_instructions: "string, extra instructions from the customer",
} as const;

export { OUTBOUND_TEXT_LIMITS };

/**
 * The outbound variable names only ClickAI sets. They are removed from any
 * contact or caller-supplied variables, so a contact column can never stand
 * in for the direction, the call id or the campaign's own objective.
 */
export function withoutReservedOutboundVariables<T>(
  vars: Record<string, T> | null | undefined,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(vars ?? {})) if (!(k in OUTBOUND_AGENT_VARIABLES)) out[k] = v;
  return out;
}

/** agent_configs columns every outbound path reads. */
export const OUTBOUND_AGENT_COLUMNS =
  "sarvam_app_id, sarvam_outbound_app_id, sarvam_outbound_app_version, sarvam_outbound_ready_app_id, sarvam_outbound_ready_version";

export interface OutboundReadiness {
  /** The inbound agent: read only to make sure it is never dialled. */
  sarvam_app_id: string | null;
  sarvam_outbound_app_id: string | null;
  sarvam_outbound_app_version: number | null;
  sarvam_outbound_ready_app_id: string | null;
  sarvam_outbound_ready_version: number | null;
}

/**
 * The Sarvam agent and version an outbound call dials, or null (refuse).
 * Only the customer's registered OUTBOUND agent, only in the version confirmed
 * for outbound, and never an agent that is also the inbound one. There is
 * deliberately no fallback to sarvam_app_id.
 */
export function outboundAgentTarget(
  agent: OutboundReadiness,
): { appId: string; appVersion: number } | null {
  const appId = agent.sarvam_outbound_app_id;
  const appVersion = agent.sarvam_outbound_app_version;
  if (!appId || !appVersion || appVersion < 1) return null;
  if (appId === agent.sarvam_app_id) return null;
  if (agent.sarvam_outbound_ready_app_id !== appId) return null;
  if (agent.sarvam_outbound_ready_version !== appVersion) return null;
  return { appId, appVersion };
}

/** True only when outboundAgentTarget would dial something. */
export function isOutboundReady(agent: OutboundReadiness): boolean {
  return outboundAgentTarget(agent) !== null;
}

/**
 * A Sarvam campaign (created in Sarvam's console) must run the customer's
 * outbound agent in its confirmed version before ClickAI uploads anyone to it.
 * Reads app_id / app_version from Sarvam's campaign record; anything missing
 * or different refuses (fail closed).
 */
export function sarvamCampaignUsesAgent(
  raw: Record<string, unknown>,
  target: { appId: string; appVersion: number },
): boolean {
  const appId = raw["app_id"];
  const version = Number(raw["app_version"]);
  return appId === target.appId && version === target.appVersion;
}

/** Customer-written text for the model: no control characters, single spaces, capped. */
export function sanitizeOutboundText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? clean.slice(0, max).trim() : undefined;
}

/**
 * The agent variables for one outbound call. Spread these LAST, so no contact
 * column, template variable or caller-supplied value can change the direction
 * or the call id.
 */
export function outboundCallVariables(input: {
  callId: string;
  objective?: unknown;
  instructions?: unknown;
}): Record<string, string> {
  const vars: Record<string, string> = {
    call_direction: "outbound",
    clickai_call_id: input.callId,
  };
  const objective = sanitizeOutboundText(input.objective, OUTBOUND_TEXT_LIMITS.objective);
  const instructions = sanitizeOutboundText(input.instructions, OUTBOUND_TEXT_LIMITS.instructions);
  if (objective) vars["campaign_objective"] = objective;
  if (instructions) vars["campaign_instructions"] = instructions;
  return vars;
}

/**
 * The outbound opening line (replaces the inbound greeting for this call
 * only). It says who is calling and asks for the moment; nothing about the
 * person or the reason is said before they confirm it is a good time.
 */
export function outboundOpeningLine(businessName: unknown): string {
  const name = sanitizeOutboundText(businessName, OUTBOUND_TEXT_LIMITS.businessName);
  return name
    ? `Hello, this is the virtual assistant calling from ${name}. Is this a good time to talk?`
    : "Hello, this is a virtual assistant calling. Is this a good time to talk?";
}

/** The business name for the opening line, from the agent's own business (same organization only). */
export async function outboundBusinessName(
  admin: Admin,
  agent: { organization_id: string; business_id: string | null },
): Promise<string | null> {
  if (!agent.business_id) return null;
  const { data, error } = await admin
    .from("businesses")
    .select("name, organization_id")
    .eq("id", agent.business_id)
    .maybeSingle();
  if (error) throw error;
  if (!data || data.organization_id !== agent.organization_id) return null;
  return data.name ?? null;
}

export type SetOutboundReadyResult =
  | {
      ok: true;
      ready: boolean;
      appId: string | null;
      appVersion: number | null;
      maxCallSeconds: number | null;
      /** false: the earlier confirmation could not be kept, so re-enabling it needs a new one. */
      evidencePreserved?: false;
    }
  | { ok: false; reason: string };

/**
 * The call lengths ClickAI accepts when confirming an outbound agent version:
 * at least 1 minute, at most the platform's hard maximum
 * (OUTBOUND_MAX_CALL_SECONDS_CAP, 5 minutes). Sarvam allows up to 60.
 */
export const OUTBOUND_MAX_CALL_SECONDS = { min: 60, max: OUTBOUND_MAX_CALL_SECONDS_CAP } as const;

/**
 * Records (or clears) the customer's registered OUTBOUND agent version as
 * confirmed for outbound calls. The write is conditional on the outbound
 * mapping it read, so a concurrent re-registration can never be marked ready
 * by mistake. The inbound agent can never be confirmed for outbound.
 */
export async function setOutboundReady(
  admin: Admin,
  input: {
    organizationId: string;
    ready: boolean;
    /**
     * The agent version's maximum call length as set in Sarvam ("Max call
     * length" / max_interaction_time_seconds), checked there by the admin.
     * Required to confirm: it bounds every call's charge and the wallet
     * reservation (admit_single_outbound_call, call finalization).
     */
    maxCallSeconds?: number | undefined;
    /** The admin making the change, recorded with any confirmation that is kept. */
    actor?: Actor;
  },
): Promise<SetOutboundReadyResult> {
  // Withdrawing (ready: false) only makes a protected customer quieter, so it stays allowed.
  if (input.ready) assertNotProtected(input.organizationId, "confirming outbound calling");
  if (input.ready) {
    const s = input.maxCallSeconds;
    if (
      typeof s !== "number" ||
      !Number.isInteger(s) ||
      s < OUTBOUND_MAX_CALL_SECONDS.min ||
      s > OUTBOUND_MAX_CALL_SECONDS.max
    )
      return {
        ok: false,
        reason:
          "Enter the agent version's maximum call length from Sarvam (1 to 5 minutes). Set it in Sarvam first; outbound calls may last at most 5 minutes.",
      };
  }
  const { data: agents, error } = await admin
    .from("agent_configs")
    .select(
      "id, organization_id, sarvam_app_id, sarvam_outbound_app_id, sarvam_outbound_app_version, sarvam_outbound_ready_app_id, sarvam_outbound_ready_version",
    )
    .eq("organization_id", input.organizationId);
  if (error) throw error;
  const own = (agents ?? []).filter((a) => a.organization_id === input.organizationId);
  if (own.length !== 1) return { ok: false, reason: "This customer must have exactly one agent." };
  const agent = own[0]!;
  if (input.ready && (!agent.sarvam_outbound_app_id || !agent.sarvam_outbound_app_version))
    return {
      ok: false,
      reason: "Register this customer's outbound Sarvam agent before confirming outbound calls.",
    };
  if (input.ready && agent.sarvam_outbound_app_id === agent.sarvam_app_id)
    return { ok: false, reason: "The outbound agent must not be the inbound agent." };
  // Re-confirming the already confirmed version stays possible; a new one needs the checkpoint.
  if (
    input.ready &&
    !(
      agent.sarvam_outbound_ready_app_id === agent.sarvam_outbound_app_id &&
      agent.sarvam_outbound_ready_version === agent.sarvam_outbound_app_version
    ) &&
    !(
      await toolAuthStatus(admin, {
        organizationId: input.organizationId,
        appId: agent.sarvam_outbound_app_id!,
        version: agent.sarvam_outbound_app_version!,
        role: "outbound",
      })
    ).confirmed
  )
    return {
      ok: false,
      reason:
        "The outbound agent's tool credentials are not confirmed for this version. Confirm them first: on this customer's provisioning page (Confirm outbound tool credentials) or with the operator bridge (outbound role). A live outbound credential is required.",
    };

  // Withdrawing or replacing a confirmation never loses it: that version can be enabled again.
  // Withdrawing goes ahead even if this record cannot be written.
  const was = {
    appId: agent.sarvam_outbound_ready_app_id,
    version: agent.sarvam_outbound_ready_version,
  };
  const replaced =
    !input.ready ||
    was.appId !== agent.sarvam_outbound_app_id ||
    was.version !== agent.sarvam_outbound_app_version;
  // Only a confirmation of the registered outbound agent: never an inbound or older mapping.
  const kept =
    replaced &&
    was.appId &&
    was.version &&
    was.appId === agent.sarvam_outbound_app_id &&
    was.appId !== agent.sarvam_app_id
      ? await preserveOutboundConfirmation(admin, {
          organizationId: input.organizationId,
          agentConfigId: agent.id,
          appId: was.appId,
          version: was.version,
          actor: input.actor,
        })
      : true;
  const lost = kept ? {} : { evidencePreserved: false as const };

  let query = admin
    .from("agent_configs")
    .update(
      input.ready
        ? {
            sarvam_outbound_ready_app_id: agent.sarvam_outbound_app_id,
            sarvam_outbound_ready_version: agent.sarvam_outbound_app_version,
            sarvam_outbound_max_call_seconds: input.maxCallSeconds!,
          }
        : {
            sarvam_outbound_ready_app_id: null,
            sarvam_outbound_ready_version: null,
            sarvam_outbound_max_call_seconds: null,
          },
    )
    .eq("id", agent.id)
    .eq("organization_id", input.organizationId);
  if (input.ready)
    query = query
      .eq("sarvam_outbound_app_id", agent.sarvam_outbound_app_id!)
      .eq("sarvam_outbound_app_version", agent.sarvam_outbound_app_version!);
  const { data: updated, error: updateError } = await query.select("id");
  if (updateError) throw updateError;
  if (!updated || updated.length === 0)
    return { ok: false, reason: "The agent mapping changed meanwhile. Reload and try again." };
  return input.ready
    ? {
        ok: true,
        ready: true,
        appId: agent.sarvam_outbound_app_id,
        appVersion: agent.sarvam_outbound_app_version,
        maxCallSeconds: input.maxCallSeconds!,
        ...lost,
      }
    : { ok: true, ready: false, appId: null, appVersion: null, maxCallSeconds: null, ...lost };
}

/**
 * Campaigns Sarvam paces (created in Sarvam's console). They are DISABLED
 * (SARVAM_CAMPAIGN_DISABLED_MESSAGE): every start and resume is refused. What ClickAI does with
 * them is stop them, which is always allowed and counts only once Sarvam shows the campaign
 * stopped. The checks a start used to need still run, to say why else it could not run, and are
 * what re-enabling would rest on; so is the re-check after Sarvam answers, which no start now
 * reaches. The status words are Sarvam's and are not verified.
 */

/** What a campaign Sarvam reports reads as when it cannot dial any more, and as when it is stopped. */
/** Every column that names a Sarvam agent a customer holds. */
const AGENT_APP_COLUMNS = [
  "sarvam_app_id",
  "sarvam_outbound_app_id",
  "sarvam_outbound_ready_app_id",
] as const;
const ENDED_CAMPAIGN_STATUSES = new Set(["cancelled", "canceled", "stopped", "completed"]);
const STOPPED_CAMPAIGN_STATUSES = new Set(["paused", ...ENDED_CAMPAIGN_STATUSES]);

export const SARVAM_CAMPAIGN_UNVERIFIED_MESSAGE =
  "The campaign could not be verified, so it was not started. Try again.";
const SARVAM_CAMPAIGN_MAYBE_RUNNING =
  "ClickAI could NOT confirm that the campaign is stopped: it may be dialling. Stop it in the Sarvam console.";

export type SarvamCampaignApi = Pick<
  SarvamTelephonyAdapter,
  "getCampaign" | "listCampaigns" | "updateCampaign"
>;

export type SarvamCampaignStatusCheck =
  | { ok: true; organizationId: string | null; pausedAt?: string | null }
  | { ok: false; organizationId: string | null; reason: string };

/**
 * Before an admin changes a provider-side (Sarvam) campaign's status. Name-only changes and
 * stopping statuses pass. Every other status is refused: with the first thing wrong with the
 * campaign or its customer, and otherwise because Sarvam-paced campaigns are disabled. A read
 * that fails refuses too (by result or by throwing).
 */
export async function checkSarvamCampaignStatusChange(
  admin: Admin,
  input: {
    providerCampaignId: string;
    status: string | undefined;
    getCampaign?: SarvamCampaignApi["getCampaign"] | undefined;
  },
): Promise<SarvamCampaignStatusCheck> {
  const status = input.status?.trim();
  const { data: rows, error } = await admin
    .from("campaigns")
    .select(
      "id, organization_id, agent_config_id, phone_number_id, status, dispatch_mode, paused_at",
    )
    .eq("provider_campaign_id", input.providerCampaignId);
  const organizationId = rows?.length === 1 ? rows[0]!.organization_id : null;
  if (!status || isStoppingCampaignStatus(status)) return { ok: true, organizationId };
  if (error) throw error;
  const refuse = (reason: string) => ({ ok: false as const, organizationId, reason });
  // Starting or resuming is refused while either global stop is on.
  if (outboundCallingDisabled()) return refuse(OUTBOUND_DISABLED_MESSAGE);
  if (await outboundEmergencyStopActive(admin)) return refuse(OUTBOUND_EMERGENCY_STOP_MESSAGE);

  if (!rows || rows.length !== 1 || !rows[0]!.agent_config_id)
    return refuse(
      "This Sarvam campaign is not mapped to exactly one ClickAI campaign with an agent.",
    );
  const campaign = rows[0]!;
  if (campaign.status === "cancelled" || campaign.status === "completed")
    return refuse(`The ClickAI campaign is ${campaign.status}.`);
  // A campaign ClickAI dials itself must not also be dialled by Sarvam.
  if (campaign.dispatch_mode !== "sarvam_campaign")
    return refuse("The ClickAI campaign is not a Sarvam-paced campaign.");
  const { data: agent, error: agentError } = await admin
    .from("agent_configs")
    .select(`organization_id, ${OUTBOUND_AGENT_COLUMNS}`)
    .eq("id", campaign.agent_config_id!)
    .maybeSingle();
  if (agentError) throw agentError;
  if (!agent || agent.organization_id !== campaign.organization_id)
    return refuse("The campaign's agent does not belong to its organization.");
  const target = outboundAgentTarget(agent);
  if (!target) return refuse(OUTBOUND_NOT_READY_MESSAGE);
  if (await customerClosedForCalls(admin, campaign.organization_id))
    return refuse(OUTBOUND_CUSTOMER_CLOSED_MESSAGE);

  const { data: locks, error: lockError } = await admin
    .from("organization_feature_locks")
    .select("locked")
    .eq("organization_id", campaign.organization_id)
    .eq("feature", "phone");
  if (lockError) throw lockError;
  if (locks?.some((l) => l.locked)) return refuse("This customer's phone service is locked.");
  const { data: numbers, error: numberError } = await admin
    .from("phone_numbers")
    .select("id, status, outbound_enabled, metadata")
    .eq("organization_id", campaign.organization_id);
  if (numberError) throw numberError;
  // Sarvam chooses the caller number, so a hold on any of the customer's numbers counts.
  if (numbers?.some((n) => n.status !== "released" && holdOf(n.metadata)))
    return refuse("A number of this customer is on an admin pause.");
  if (campaign.phone_number_id) {
    const caller = numbers?.find((n) => n.id === campaign.phone_number_id);
    if (!caller || caller.status !== "active" || !caller.outbound_enabled)
      return refuse("The campaign's caller number is not this customer's active outbound number.");
  }

  if (!input.getCampaign) return refuse(SARVAM_CAMPAIGN_UNVERIFIED_MESSAGE);
  const record = await input.getCampaign(input.providerCampaignId);
  if (
    record.campaignId !== input.providerCampaignId ||
    !sarvamCampaignUsesAgent(record.raw, target)
  )
    return refuse(
      "The Sarvam campaign does not run this customer's confirmed outbound agent version.",
    );
  // No path returns ok for a start: nothing above can make Sarvam's own calls pass ClickAI's checks.
  return refuse(SARVAM_CAMPAIGN_DISABLED_MESSAGE);
}

/** The status Sarvam reports for the campaign now, or null when that cannot be told. */
async function sarvamCampaignStatus(api: SarvamCampaignApi, id: string): Promise<string | null> {
  try {
    const { campaignId, raw } = await api.getCampaign(id);
    const status = raw["status"];
    return campaignId === id && typeof status === "string" ? status.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Stops a Sarvam campaign. True only when Sarvam then shows it stopped or ended. Never throws. */
export async function stopSarvamCampaign(api: SarvamCampaignApi, id: string): Promise<boolean> {
  if (ENDED_CAMPAIGN_STATUSES.has((await sarvamCampaignStatus(api, id)) ?? "")) return true;
  // Sent even when it already reads as paused, so that a start still on its way is overtaken.
  await api.updateCampaign(id, { status: "paused" }).catch(() => undefined);
  return STOPPED_CAMPAIGN_STATUSES.has((await sarvamCampaignStatus(api, id)) ?? "");
}

export interface SarvamCampaignChange {
  /**
   * updated: done (a stop: confirmed). refused: nothing sent. failed: Sarvam did not do it.
   * stopped_after_start: started or maybe started, then stopped and confirmed.
   * stop_unconfirmed: may be dialling.
   */
  outcome: "updated" | "refused" | "failed" | "stopped_after_start" | "stop_unconfirmed";
  organizationId: string | null;
  message?: string;
}

/** An admin's change of a Sarvam campaign: checked, sent, then checked again or confirmed. */
export async function changeSarvamCampaign(
  admin: Admin,
  api: SarvamCampaignApi,
  input: { providerCampaignId: string; status?: string | undefined; name?: string | undefined },
): Promise<SarvamCampaignChange> {
  const id = input.providerCampaignId.trim();
  const status = input.status?.trim() || undefined;
  const stopping = Boolean(status && isStoppingCampaignStatus(status));
  const starting = Boolean(status) && !stopping;
  const check = () =>
    checkSarvamCampaignStatusChange(admin, {
      providerCampaignId: id,
      status,
      getCampaign: (campaignId) => api.getCampaign(campaignId),
    }).catch((): SarvamCampaignStatusCheck => ({
      ok: false,
      organizationId: null,
      reason: SARVAM_CAMPAIGN_UNVERIFIED_MESSAGE,
    }));

  const before = await check();
  const done = (
    outcome: SarvamCampaignChange["outcome"],
    message?: string,
  ): SarvamCampaignChange => ({
    outcome,
    organizationId: before.organizationId,
    ...(message ? { message } : {}),
  });
  if (!before.ok) return done("refused", before.reason);
  // A stop marks ClickAI's record, so that a start running at the same time sees it.
  if (stopping)
    await admin
      .from("campaigns")
      .update({ paused_at: new Date().toISOString() })
      .eq("provider_campaign_id", id);

  let failure: Error | null = null;
  try {
    await api.updateCampaign(id, { name: input.name?.trim() || undefined, status });
  } catch (err) {
    failure = err as Error;
  }
  if (stopping)
    return STOPPED_CAMPAIGN_STATUSES.has((await sarvamCampaignStatus(api, id)) ?? "")
      ? done("updated")
      : done("stop_unconfirmed", SARVAM_CAMPAIGN_MAYBE_RUNNING);
  if (!starting) return failure ? done("failed", failure.message) : done("updated");

  const revoke = async (why: string) =>
    (await stopSarvamCampaign(api, id))
      ? done("stopped_after_start", `${why} The campaign was stopped (Sarvam confirms it).`)
      : done("stop_unconfirmed", `${why} ${SARVAM_CAMPAIGN_MAYBE_RUNNING}`);
  const rejected =
    failure instanceof TelephonyAdapterError && !failure.outcomeUnknown && failure.status < 500;
  if (failure && !rejected) return revoke(`Sarvam did not confirm the start (${failure.message}).`);
  // Closed, stopped, held or paused while Sarvam was being asked: undone.
  const after = await check();
  if (!after.ok) return revoke(after.reason);
  if (after.pausedAt !== before.pausedAt)
    return revoke("The campaign was paused while it was being started.");
  return failure ? done("failed", failure.message) : done("updated");
}

/**
 * While a global stop is on (the kill switch, or the database emergency stop: one that cannot be
 * read counts), stops every campaign in ClickAI's Sarvam workspace that could still dial, and
 * throws unless Sarvam then shows each one stopped. Run every minute, so one started or resumed
 * in Sarvam meanwhile is stopped again. Lifting the stop resumes nothing.
 */
export async function stopSarvamCampaignsForGlobalStop(
  admin: Admin,
  api: SarvamCampaignApi | null,
): Promise<{ skipped: "no_global_stop" } | { stopped: string[] }> {
  if (!outboundCallingDisabled() && !(await outboundEmergencyStopActive(admin)))
    return { skipped: "no_global_stop" };
  if (!api)
    throw new Error(
      "A global stop is on and Sarvam is not connected: check the Sarvam console for running campaigns.",
    );
  // A status ClickAI does not know counts as dialling.
  const live = (await api.listCampaigns())
    .filter((c) => !STOPPED_CAMPAIGN_STATUSES.has(String(c.raw["status"]).trim().toLowerCase()))
    .map((c) => c.campaignId);
  const confirmed = await Promise.all(live.map((id) => stopSarvamCampaign(api, id)));
  const unconfirmed = live.filter((_, i) => !confirmed[i]);
  if (unconfirmed.length)
    throw new Error(
      `Sarvam campaign ${unconfirmed.join(", ")}: not confirmed stopped while a global stop is on. It may still be dialling: stop it in the Sarvam console.`,
    );
  return { stopped: live };
}

/**
 * For a customer being closed: stops every Sarvam campaign that is mapped to them or that runs
 * one of their agents, and returns what is NOT confirmed stopped, in words for the admin.
 */
export async function stopCustomerSarvamCampaigns(
  admin: Admin,
  api: SarvamCampaignApi | null,
  organizationId: string,
): Promise<string[]> {
  const incomplete: string[] = [];
  const [mapped, agents] = await Promise.all([
    admin
      .from("campaigns")
      .select("provider_campaign_id")
      .eq("organization_id", organizationId)
      .not("provider_campaign_id", "is", null),
    admin
      .from("agent_configs")
      .select(AGENT_APP_COLUMNS.join(", "))
      .eq("organization_id", organizationId),
  ]);
  if (mapped.error)
    incomplete.push(
      `This customer's Sarvam campaign records could not be read: ${mapped.error.message}`,
    );
  if (agents.error)
    incomplete.push(`This customer's agents could not be read: ${agents.error.message}`);
  const targets = new Set((mapped.data ?? []).map((c) => c.provider_campaign_id!));
  const own = new Set(
    ((agents.data ?? []) as unknown as Record<(typeof AGENT_APP_COLUMNS)[number], string | null>[])
      .flatMap((a) => AGENT_APP_COLUMNS.map((column) => a[column]))
      .filter((v): v is string => Boolean(v)),
  );
  /** Which other customers have this agent on record, now or as confirmed. */
  const otherHolders = (appIds: string[]) =>
    Promise.all(
      AGENT_APP_COLUMNS.map((column) =>
        admin
          .from("agent_configs")
          .select(`organization_id, ${column}`)
          .in(column, appIds)
          .neq("organization_id", organizationId),
      ),
    );
  if (!targets.size && !own.size) return incomplete;
  if (!api)
    return [
      ...incomplete,
      `Sarvam is not connected, so ClickAI could not stop or check this customer's Sarvam campaigns${targets.size ? ` (${[...targets].join(", ")})` : ""}. Check the Sarvam console.`,
    ];

  const listed = await api.listCampaigns().catch((err: Error) => {
    incomplete.push(
      `Sarvam campaigns could not be listed (${err.message}): one started in the Sarvam console for this customer may still be dialling.`,
    );
    return [];
  });
  // Campaigns not shown to be this customer's, which may still dial: [id, agent if Sarvam says].
  const unclaimed: [string, string][] = [];
  for (const { campaignId, raw } of listed) {
    const appId = typeof raw["app_id"] === "string" ? raw["app_id"] : "";
    if (appId && own.has(appId)) targets.add(campaignId);
    else if (
      !targets.has(campaignId) &&
      !ENDED_CAMPAIGN_STATUSES.has(String(raw["status"]).toLowerCase())
    )
      unclaimed.push([campaignId, appId]);
  }
  if (unclaimed.length) {
    const apps = [...new Set(unclaimed.map(([, app]) => app).filter(Boolean))];
    const [mappedElsewhere, holders] = await Promise.all([
      admin
        .from("campaigns")
        .select("provider_campaign_id")
        .in(
          "provider_campaign_id",
          unclaimed.map(([id]) => id),
        ),
      apps.length ? otherHolders(apps) : [],
    ]);
    const known = new Set((mappedElsewhere.data ?? []).map((c) => c.provider_campaign_id));
    // A failed read leaves an agent unrecorded, so its campaigns are reported.
    const held = new Set(
      holders.every((r) => !r.error)
        ? holders.flatMap((r) => (r.data ?? []).flatMap((row) => Object.values(row as object)))
        : [],
    );
    const unknown = unclaimed.filter(([id, app]) => !known.has(id) && !held.has(app));
    const nameless = unknown.filter(([, app]) => !app).map(([id]) => id);
    if (nameless.length)
      incomplete.push(
        `Sarvam campaign ${nameless.join(", ")}: Sarvam does not say which agent it runs, so ClickAI cannot tell whether it is this customer's. Check it in the Sarvam console.`,
      );
    for (const [id, app] of unknown.filter(([, app]) => app))
      incomplete.push(
        `Sarvam campaign ${id}: it runs agent ${app}, which is on no customer's record, so ClickAI did not stop it. If it is this customer's, it may still be dialling: check it in the Sarvam console.`,
      );
  }

  for (const id of targets) {
    const record =
      listed.find((c) => c.campaignId === id) ?? (await api.getCampaign(id).catch(() => null));
    const appId = record?.raw["app_id"];
    // A wrong mapping, or a shared agent, must not stop someone else's campaign.
    if (typeof appId === "string" && appId) {
      const others = await otherHolders([appId]);
      if (others.some((r) => r.error || r.data?.length)) {
        incomplete.push(
          `Sarvam campaign ${id}: it runs another customer's agent too (or that could not be ruled out), so it was not stopped. Check it in the Sarvam console.`,
        );
        continue;
      }
    }
    if (!(await stopSarvamCampaign(api, id)))
      incomplete.push(
        `Sarvam campaign ${id}: ClickAI could not confirm that it stopped. It may still be dialling: stop it in the Sarvam console.`,
      );
  }
  return incomplete;
}
