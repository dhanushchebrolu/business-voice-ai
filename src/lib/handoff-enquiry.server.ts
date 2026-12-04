/**
 * Human handoff and unanswered enquiries, for every customer's agent (docs/handoff-enquiries.md).
 *
 * When the agent cannot answer, it asks whether the caller wants to be connected to the team and
 * calls save_enquiry with the answer. ClickAI saves the enquiry first, whatever happens next, then
 * says whether to start the platform's call transfer. Nothing here is per customer, per category
 * or per agent: the transfer number and whether transfer is on come from the customer's own
 * ClickAI settings at the moment of the call.
 *
 * Honest outcomes only: ClickAI never records "connected", "unanswered" or "busy" from what the
 * model says. A transfer handed to the platform is "attempted"; one the platform reported back as
 * failed (the agent is still on the call and says so) is "failed".
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { normalizeCustomerPhone } from "./phone-number.ts";
import { UNIVERSAL_CAPABILITIES } from "./universal-agent-config.ts";

type Client = SupabaseClient<Database>;

export type HandoffConsent = "accepted" | "declined";
export type TransferOutcome =
  "connected" | "unanswered" | "busy" | "failed" | "not_attempted" | "attempted";

/** agent_configs.capabilities keys that switch on the human transfer. */
const TRANSFER_KEYS = UNIVERSAL_CAPABILITIES.find((c) => c.id === "call_transfer")?.keys ?? [];

/** Writes retried on a transient database error; a constraint error is final. */
export const HANDOFF_SAVE_ATTEMPTS = 3;

export function parseConsent(v: unknown): HandoffConsent | null {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (["accepted", "accept", "yes", "true"].includes(s)) return "accepted";
  if (["declined", "decline", "no", "false"].includes(s)) return "declined";
  return null;
}

/**
 * What happens to this handoff. `transferReady`: the agent was built with the platform transfer
 * (a fixed value on its save_enquiry tool), so it can actually start one. `transferNumber`: the
 * customer's team number, or null when transfer is off or has no valid number.
 */
export function handoffDecision(o: {
  consent: HandoffConsent;
  transferFailed: boolean;
  transferReady: boolean;
  transferNumber: string | null;
}): { transfer: "start" | "none"; outcome: TransferOutcome } {
  if (o.consent === "declined") return { transfer: "none", outcome: "not_attempted" };
  if (o.transferFailed) return { transfer: "none", outcome: "failed" };
  if (o.transferReady && o.transferNumber) return { transfer: "start", outcome: "attempted" };
  return { transfer: "none", outcome: "not_attempted" };
}

/** The customer's team number when human transfer is on for this agent; null otherwise. */
export async function transferNumberFor(
  db: Client,
  scope: { organizationId: string; agentConfigId: string; businessId: string },
): Promise<string | null> {
  const [{ data: agent, error }, { data: business, error: bizError }] = await Promise.all([
    db
      .from("agent_configs")
      .select("organization_id, capabilities, transfer_number")
      .eq("id", scope.agentConfigId)
      .maybeSingle(),
    db
      .from("businesses")
      .select("organization_id, country")
      .eq("id", scope.businessId)
      .maybeSingle(),
  ]);
  if (error) throw error;
  if (bizError) throw bizError;
  if (!agent || agent.organization_id !== scope.organizationId) return null;
  const caps = (agent.capabilities ?? {}) as Record<string, boolean>;
  if (!TRANSFER_KEYS.some((k) => caps[k] === true) || !agent.transfer_number) return null;
  const country = business?.organization_id === scope.organizationId ? business.country : null;
  return normalizeCustomerPhone(agent.transfer_number, country ?? "IN");
}

export interface HandoffEnquiry {
  /** The call's lead id (callLeadId): one row per call, shared with callbacks and the call outcome. */
  leadId: string;
  organizationId: string;
  businessId: string;
  agentConfigId: string;
  interactionId: string;
  phone: string | null;
  name: string | null;
  /** Null on the follow-up that only reports a failed transfer. */
  question: string | null;
  reason: string | null;
  consent: HandoffConsent;
  outcome: TransferOutcome;
  at: Date;
}

const transient = (e: { code?: string } | null) =>
  !!e && !["23505", "23514", "23503", "22001", "42501"].includes(e.code ?? "");

/**
 * Saves the enquiry on the call's lead. Idempotent: a repeat (the tool retried, or the agent
 * called it twice) updates the same row; a second, different question on the same call is
 * appended; an outcome never goes from failed back to attempted. Returns false when it could not
 * be saved after HANDOFF_SAVE_ATTEMPTS.
 */
export async function saveHandoffEnquiry(db: Client, e: HandoffEnquiry): Promise<boolean> {
  for (let attempt = 1; attempt <= HANDOFF_SAVE_ATTEMPTS; attempt++) {
    try {
      const r = await saveOnce(db, e);
      if (r !== "retry") return r === "saved";
    } catch (err) {
      // A dropped connection or timeout: try again within the bounded attempts.
      console.error("handoff:save_failed", { attempt, error: (err as Error).message });
    }
  }
  return false;
}

async function saveOnce(db: Client, e: HandoffEnquiry): Promise<"saved" | "retry" | "failed"> {
  const { data: existing, error: readError } = await db
    .from("leads")
    .select("id, organization_id, name, phone, enquiry_question, transfer_outcome")
    .eq("id", e.leadId)
    .eq("organization_id", e.organizationId)
    .maybeSingle();
  if (readError) {
    return transient(readError) ? "retry" : "failed";
  }
  const handoff = {
    interaction_id: e.interactionId,
    agent_config_id: e.agentConfigId,
    handoff_consent: e.consent,
    transfer_outcome: e.outcome,
    handoff_at: e.at.toISOString(),
  };
  if (existing) {
    const asked = existing.enquiry_question ?? "";
    const question =
      !e.question || asked.includes(e.question)
        ? asked
        : asked
          ? `${asked}\n${e.question}`
          : e.question;
    const { error } = await db
      .from("leads")
      .update({
        ...handoff,
        // A failed transfer stays failed if the agent repeats an earlier call.
        transfer_outcome:
          existing.transfer_outcome === "failed" && e.outcome === "attempted"
            ? "failed"
            : e.outcome,
        ...(e.reason ? { unanswered_reason: e.reason.slice(0, 200) } : {}),
        enquiry_question: question.slice(0, 2000) || null,
        ...(existing.name ? {} : e.name ? { name: e.name } : {}),
        ...(existing.phone ? {} : e.phone ? { phone: e.phone } : {}),
      })
      .eq("id", e.leadId)
      .eq("organization_id", e.organizationId);
    if (!error) return "saved";
    return transient(error) ? "retry" : "failed";
  }
  const { error } = await db.from("leads").insert({
    id: e.leadId,
    organization_id: e.organizationId,
    business_id: e.businessId,
    name: e.name,
    phone: e.phone,
    source: "phone",
    asked_about: e.question?.slice(0, 200) ?? "unanswered enquiry",
    enquiry_question: e.question?.slice(0, 2000) ?? null,
    unanswered_reason: e.reason?.slice(0, 200) ?? null,
    ...handoff,
  });
  if (!error) return "saved";
  // Another request saved this call's lead first: go round and update it.
  return (error as { code?: string }).code === "23505" || transient(error) ? "retry" : "failed";
}
