/**
 * The business owner's human handoff settings (docs/handoff-enquiries.md, "Owner settings"):
 * whether the agent may transfer a caller to the team, the team's number, and its verification.
 *
 * - The number is the owner's own: validated as E.164, and refused when it is one of ClickAI's
 *   agent numbers (a transfer there would ring an AI agent, possibly another customer's).
 * - It is read at each call, so changing it needs no agent rebuild; it is never put in the agent.
 * - Real callers are transferred only to a verified number. Until then save_enquiry transfers only
 *   the customer's test callers, and a test call that Sarvam's own record shows was transferred
 *   (end reason CALL_TRANSFER), confirmed by the owner as answered, verifies exactly that number.
 *   A changed number is unverified again until it passes the same test.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { requireBusinessAccess } from "./agent-service.server";
import { parseTeamNumber } from "./handoff-number.ts";
import { destinationSha } from "./handoff-enquiry.server.ts";
import { UNIVERSAL_CAPABILITIES } from "./universal-agent-config.ts";

/** agent_configs.capabilities keys that switch human transfer on (both are written). */
const TRANSFER_KEYS = UNIVERSAL_CAPABILITIES.find((c) => c.id === "call_transfer")?.keys ?? [];
/** A test transfer verifies the number only while it is recent. */
export const TEST_TRANSFER_MAX_AGE_MS = 24 * 60 * 60_000;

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
}

type Admin = Awaited<typeof import("@/integrations/supabase/client.server")>["supabaseAdmin"];

async function loadAgent(admin: Admin, businessId: string, organizationId: string) {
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
  admin: Admin,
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
  };
}

const businessInput = z.object({ businessId: z.string().uuid() });

export const getHandoffSettings = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => businessInput.parse(d))
  .handler(async ({ data, context }): Promise<HandoffSettings> => {
    const { organizationId } = await requireBusinessAccess(context.supabase, data.businessId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const agent = await loadAgent(supabaseAdmin, data.businessId, organizationId);
    const base = settingsOf(agent, null);
    const test = base.number
      ? await latestTestTransfer(supabaseAdmin, agent, base.number, new Date())
      : null;
    return settingsOf(agent, test);
  });

const saveInput = z.object({
  businessId: z.string().uuid(),
  enabled: z.boolean(),
  number: z.string().trim().max(30),
});

export const saveHandoffSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => saveInput.parse(d))
  .handler(async ({ data, context }): Promise<HandoffSettings> => {
    const { organizationId } = await requireBusinessAccess(context.supabase, data.businessId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const agent = await loadAgent(supabaseAdmin, data.businessId, organizationId);
    let number: string | null = null;
    if (data.number) {
      const parsed = parseTeamNumber(data.number);
      if (!parsed.ok) throw new Error(parsed.error);
      number = parsed.e164;
      // Never a ClickAI agent number (this customer's or anyone's): the call would loop to an AI.
      const { data: clash, error } = await supabaseAdmin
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
    if (data.enabled && !number) throw new Error("Enter your team's number to turn on transfers.");
    const capabilities = {
      ...((agent.capabilities ?? {}) as Record<string, boolean>),
      ...Object.fromEntries(TRANSFER_KEYS.map((k) => [k, data.enabled])),
    };
    const { error } = await supabaseAdmin
      .from("agent_configs")
      .update({ capabilities, transfer_number: number })
      .eq("id", agent.id)
      .eq("organization_id", organizationId);
    if (error) throw new Error("Could not save. Please retry.");
    const saved = await loadAgent(supabaseAdmin, data.businessId, organizationId);
    return settingsOf(
      saved,
      number ? await latestTestTransfer(supabaseAdmin, saved, number, new Date()) : null,
    );
  });

const verifyInput = z.object({
  businessId: z.string().uuid(),
  /** The owner confirms the team phone rang and was answered: Sarvam reports no leg status. */
  answered: z.literal(true),
});

export const confirmTestTransfer = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => verifyInput.parse(d))
  .handler(async ({ data, context }): Promise<HandoffSettings> => {
    const { organizationId } = await requireBusinessAccess(context.supabase, data.businessId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const agent = await loadAgent(supabaseAdmin, data.businessId, organizationId);
    const current = settingsOf(agent, null);
    if (!current.number) throw new Error("Save your team's number first.");
    if (current.verified) return current;
    const now = new Date();
    const test = await latestTestTransfer(supabaseAdmin, agent, current.number, now);
    if (!test.event)
      throw new Error(
        "No test transfer to this number in the last 24 hours. Call your agent from a test number, ask for the team and say yes, then try again.",
      );
    if (!agent.sarvam_app_id) throw new Error("Your agent is not connected to Sarvam yet.");
    const { getTelephonyAdapter } = await import("@/lib/telephony.server");
    const { SarvamTelephonyAdapter } = await import("@/lib/telephony/sarvam-provider.server");
    const adapter = getTelephonyAdapter("sarvam");
    if (!adapter || !(adapter instanceof SarvamTelephonyAdapter))
      throw new Error("Call records are not available right now. Please retry later.");
    const at = new Date(test.event.at);
    const record = await adapter.findInteractionEnd(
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
    const { error } = await supabaseAdmin
      .from("agent_configs")
      .update({
        transfer_verified_number: current.number,
        transfer_verified_at: now.toISOString(),
        transfer_verification_interaction_id: test.event.interactionId,
      })
      .eq("id", agent.id)
      .eq("organization_id", organizationId)
      // Only the number that was tested: a change made meanwhile is not verified by this test.
      .eq("transfer_number", agent.transfer_number!);
    if (error) throw new Error("Could not save the verification. Please retry.");
    return settingsOf(await loadAgent(supabaseAdmin, data.businessId, organizationId), null);
  });
