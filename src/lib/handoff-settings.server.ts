/**
 * The business owner's human handoff settings (docs/handoff-enquiries.md, "Owner settings"):
 * whether the agent may transfer a caller to the team, the team's number, and its verification.
 * handoff-settings.functions.ts exposes these to the dashboard; they live here so they can be
 * tested without the server-function runtime.
 *
 * - Who: any member of the workspace may read the settings; only an owner or admin may change
 *   them or verify a number (HANDOFF_MANAGER_ROLES), because they decide where live calls go.
 * - The number is the owner's own: validated as E.164, and refused when it is one of ClickAI's
 *   agent numbers (a transfer there would ring an AI agent, possibly another customer's).
 * - It is read at each call, so changing it needs no agent rebuild; it is never put in the agent.
 * - Real callers are transferred only to a verified number. Until then save_enquiry transfers only
 *   the customer's test callers, and a test call that Sarvam's own record shows was transferred
 *   (end reason CALL_TRANSFER), confirmed by the owner as answered, verifies exactly that number.
 *   A changed number is unverified again until it passes the same test.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { requireBusinessAccess } from "./agent-service.server.ts";
import { parseTeamNumber } from "./handoff-number.ts";
import { destinationSha } from "./handoff-enquiry.server.ts";
import { memberRole } from "./outbound-authorization.server.ts";
import type { SarvamInteractionEnd } from "./telephony/sarvam-api-client.server.ts";
import { UNIVERSAL_CAPABILITIES } from "./universal-agent-config.ts";

type Client = SupabaseClient<Database>;

/** agent_configs.capabilities keys that switch human transfer on (both are written). */
const TRANSFER_KEYS = UNIVERSAL_CAPABILITIES.find((c) => c.id === "call_transfer")?.keys ?? [];
/** A test transfer verifies the number only while it is recent. */
export const TEST_TRANSFER_MAX_AGE_MS = 24 * 60 * 60_000;
/** Roles that may change the handoff settings or verify a number. */
export const HANDOFF_MANAGER_ROLES: readonly string[] = ["owner", "admin"];
export const HANDOFF_ROLE_MESSAGE =
  "Only a workspace owner or admin can change the human handoff settings.";
const NOT_FOUND = "Business not found in your workspace.";

export interface HandoffSettings {
  enabled: boolean;
  /** The saved team number, E.164; null when none (or the stored value is not valid). */
  number: string | null;
  verified: boolean;
  verifiedAt: string | null;
  /** The latest test transfer to the saved number, waiting for the owner's confirmation. */
  pendingTest: { interactionId: string; at: string } | null;
  /** How many test caller numbers the agent has (they can test an unverified number). */
  testCallerCount: number;
  /**
   * What a caller who accepts gets right now: transferred (verified), test callers only
   * (unverified), or saved enquiry only (off or no number).
   */
  mode: "transfer" | "test_callers_only" | "enquiry_only";
  /** The signed-in user may change these settings (an owner or admin). */
  canManage: boolean;
}

export interface HandoffSettingsDeps {
  /** The signed-in user's own client: the business and their membership are read under RLS. */
  supabase: Client;
  supabaseAdmin: Client;
  userId: string;
  now: Date;
  /** Sarvam's record of one call; null when Sarvam's call records are not available. */
  findInteractionEnd?:
    | ((
        appId: string,
        interactionId: string,
        since: Date,
        until: Date,
      ) => Promise<SarvamInteractionEnd | null>)
    | null;
}

/**
 * The business's workspace, once the user is a member of it, and whether they may manage the
 * handoff. A business the user cannot see and one they are not a member of give the same answer.
 */
async function handoffAccess(deps: HandoffSettingsDeps, businessId: string) {
  const { organizationId } = await requireBusinessAccess(deps.supabase, businessId);
  const role = await memberRole(deps.supabase, deps.userId, organizationId);
  if (!role) throw new Error(NOT_FOUND);
  return { organizationId, canManage: HANDOFF_MANAGER_ROLES.includes(role) };
}

async function requireHandoffManager(deps: HandoffSettingsDeps, businessId: string) {
  const access = await handoffAccess(deps, businessId);
  if (!access.canManage) throw new Error(HANDOFF_ROLE_MESSAGE);
  return access.organizationId;
}

async function loadAgent(admin: Client, businessId: string, organizationId: string) {
  const { data, error } = await admin
    .from("agent_configs")
    .select(
      "id, organization_id, capabilities, transfer_number, transfer_verified_number, transfer_verified_at, sarvam_app_id",
    )
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error("Could not load your agent. Please retry.");
  if (!data || data.organization_id !== organizationId)
    throw new Error("Agent configuration not found for this business.");
  return data;
}

/** The newest test-call handoff that transferred to `number`, within TEST_TRANSFER_MAX_AGE_MS. */
async function latestTestTransfer(
  admin: Client,
  agent: { id: string; organization_id: string },
  number: string,
  now: Date,
) {
  const { data: integrations, error } = await admin
    .from("sarvam_agent_integrations")
    .select("id, test_caller_numbers")
    .eq("organization_id", agent.organization_id)
    .eq("agent_config_id", agent.id);
  if (error) throw new Error("Could not load your agent. Please retry.");
  const ids = (integrations ?? []).map((i) => i.id);
  const testCallerCount = new Set((integrations ?? []).flatMap((i) => i.test_caller_numbers ?? []))
    .size;
  if (!ids.length) return { event: null, testCallerCount };
  const { data: events, error: eventsError } = await admin
    .from("sarvam_agent_events")
    .select("interaction_id, created_at, detail")
    .eq("organization_id", agent.organization_id)
    .in("integration_id", ids)
    .eq("kind", "handoff")
    .eq("detail->>test_call", "true")
    // Chat/eval tests (and events written before this marker existed) never dial the number.
    .eq("detail->>caller", "phone")
    .eq("detail->>transfer", "start")
    .eq("detail->>destination_sha", await destinationSha(number))
    .gt("created_at", new Date(now.getTime() - TEST_TRANSFER_MAX_AGE_MS).toISOString())
    .order("created_at", { ascending: false })
    .limit(1);
  if (eventsError) throw new Error("Could not load your test calls. Please retry.");
  const e = events?.[0];
  return {
    event: e?.interaction_id ? { interactionId: e.interaction_id, at: e.created_at } : null,
    testCallerCount,
  };
}

function settingsOf(
  agent: Awaited<ReturnType<typeof loadAgent>>,
  test: Awaited<ReturnType<typeof latestTestTransfer>> | null,
  canManage: boolean,
): HandoffSettings {
  const caps = (agent.capabilities ?? {}) as Record<string, boolean>;
  const enabled = TRANSFER_KEYS.some((k) => caps[k] === true);
  const parsed = agent.transfer_number ? parseTeamNumber(agent.transfer_number) : null;
  const number = parsed?.ok ? parsed.e164 : null;
  const verified = Boolean(number && agent.transfer_verified_number === number);
  return {
    enabled,
    number,
    verified,
    verifiedAt: verified ? agent.transfer_verified_at : null,
    pendingTest: verified ? null : (test?.event ?? null),
    testCallerCount: test?.testCallerCount ?? 0,
    mode: !enabled || !number ? "enquiry_only" : verified ? "transfer" : "test_callers_only",
    canManage,
  };
}

export async function readHandoffSettings(
  deps: HandoffSettingsDeps,
  businessId: string,
): Promise<HandoffSettings> {
  const { organizationId, canManage } = await handoffAccess(deps, businessId);
  const agent = await loadAgent(deps.supabaseAdmin, businessId, organizationId);
  const base = settingsOf(agent, null, canManage);
  const test = base.number
    ? await latestTestTransfer(deps.supabaseAdmin, agent, base.number, deps.now)
    : null;
  return settingsOf(agent, test, canManage);
}

export async function writeHandoffSettings(
  deps: HandoffSettingsDeps,
  input: { businessId: string; enabled: boolean; number: string },
): Promise<HandoffSettings> {
  const organizationId = await requireHandoffManager(deps, input.businessId);
  const admin = deps.supabaseAdmin;
  const agent = await loadAgent(admin, input.businessId, organizationId);
  let number: string | null = null;
  if (input.number.trim()) {
    const parsed = parseTeamNumber(input.number);
    if (!parsed.ok) throw new Error(parsed.error);
    number = parsed.e164;
    // Never a ClickAI agent number (this customer's or anyone's): the call would loop to an AI.
    const { data: clash, error } = await admin
      .from("phone_numbers")
      .select("id")
      .eq("e164", number)
      .limit(1);
    if (error) throw new Error("Could not check that number. Please retry.");
    if (clash?.length)
      throw new Error(
        "That is a ClickAI agent number. Enter a number your team answers in person.",
      );
  }
  if (input.enabled && !number) throw new Error("Enter your team's number to turn on transfers.");
  const capabilities = {
    ...((agent.capabilities ?? {}) as Record<string, boolean>),
    ...Object.fromEntries(TRANSFER_KEYS.map((k) => [k, input.enabled])),
  };
  const { error } = await admin
    .from("agent_configs")
    .update({ capabilities, transfer_number: number })
    .eq("id", agent.id)
    .eq("organization_id", organizationId);
  if (error) throw new Error("Could not save. Please retry.");
  const saved = await loadAgent(admin, input.businessId, organizationId);
  return settingsOf(
    saved,
    number ? await latestTestTransfer(admin, saved, number, deps.now) : null,
    true,
  );
}

export async function verifyHandoffNumber(
  deps: HandoffSettingsDeps,
  businessId: string,
): Promise<HandoffSettings> {
  const organizationId = await requireHandoffManager(deps, businessId);
  const admin = deps.supabaseAdmin;
  const agent = await loadAgent(admin, businessId, organizationId);
  const current = settingsOf(agent, null, true);
  if (!current.number) throw new Error("Save your team's number first.");
  if (current.verified) return current;
  const test = await latestTestTransfer(admin, agent, current.number, deps.now);
  if (!test.event)
    throw new Error(
      "No test transfer to this number in the last 24 hours. Call your agent from a test number, ask for the team and say yes, then try again.",
    );
  if (!agent.sarvam_app_id) throw new Error("Your agent is not connected to Sarvam yet.");
  if (!deps.findInteractionEnd)
    throw new Error("Call records are not available right now. Please retry later.");
  const at = new Date(test.event.at);
  const record = await deps.findInteractionEnd(
    agent.sarvam_app_id,
    test.event.interactionId,
    new Date(at.getTime() - 2 * 60 * 60_000),
    new Date(at.getTime() + 2 * 60 * 60_000),
  );
  if (!record)
    throw new Error("The test call's record is not available yet. Try again in a few minutes.");
  if (record.endReason?.toUpperCase() !== "CALL_TRANSFER")
    throw new Error(
      "The test call was not transferred (the call record does not show a transfer). Check the number and test again.",
    );
  const { error } = await admin
    .from("agent_configs")
    .update({
      transfer_verified_number: current.number,
      transfer_verified_at: deps.now.toISOString(),
      transfer_verification_interaction_id: test.event.interactionId,
    })
    .eq("id", agent.id)
    .eq("organization_id", organizationId)
    // Only the number that was tested: a change made meanwhile is not verified by this test.
    .eq("transfer_number", agent.transfer_number!);
  if (error) throw new Error("Could not save the verification. Please retry.");
  return settingsOf(await loadAgent(admin, businessId, organizationId), null, true);
}
