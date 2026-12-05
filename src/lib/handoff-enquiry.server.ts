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
 * failed (the agent is still on the call and says so) is "failed". After the call, Sarvam's own
 * call record moves "attempted" on (handoff-transfer-reconcile.server.ts): "initiated" when it
 * transferred the call, "not_transferred" when the call ended without one, and connected / busy /
 * unanswered / rejected / failed only from the transferred leg's status in that record.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { normalizeCustomerPhone } from "./phone-number.ts";
import { UNIVERSAL_CAPABILITIES } from "./universal-agent-config.ts";

type Client = SupabaseClient<Database>;

export type HandoffConsent = "accepted" | "declined";
export type TransferOutcome =
  | "connected"
  | "unanswered"
  | "busy"
  | "rejected"
  | "failed"
  | "not_attempted"
  | "attempted"
  | "initiated"
  | "not_transferred";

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
 * (a fixed value on its save_enquiry tool), so it can actually start one. `destination`: the
 * customer's team number (null when transfer is off or has no valid number) and whether that exact
 * number passed a test transfer. An unverified number is dialled only for the customer's test
 * callers, which is how it gets verified; every other caller is told the team will get back.
 */
export function handoffDecision(o: {
  consent: HandoffConsent;
  transferFailed: boolean;
  transferReady: boolean;
  destination: TransferDestination;
  testCall: boolean;
}): { transfer: "start" | "none"; outcome: TransferOutcome } {
  if (o.consent === "declined") return { transfer: "none", outcome: "not_attempted" };
  if (o.transferFailed) return { transfer: "none", outcome: "failed" };
  const { number, verified } = o.destination;
  if (o.transferReady && number && (verified || o.testCall))
    return { transfer: "start", outcome: "attempted" };
  return { transfer: "none", outcome: "not_attempted" };
}

export interface TransferDestination {
  /** E.164; null when human transfer is off for this agent or the number is not valid. */
  number: string | null;
  /** The number is exactly the one that passed a supervised test transfer. */
  verified: boolean;
}

const NO_DESTINATION: TransferDestination = { number: null, verified: false };

/** Sha-256 of a destination, so events can name the number a test used without storing it. */
export async function destinationSha(number: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(number));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * What Sarvam's call record says about a transfer ClickAI asked for. `endReason` is the call's
 * end_reason; CALL_TRANSFER means the platform transferred the live call. `legStatus` is the
 * transferred leg's status when the record carries one: it alone can say the team answered, was
 * busy or did not answer. Never guessed: an unrecognised status keeps "initiated".
 */
export function providerTransferOutcome(
  endReason: string | null,
  legStatus: string | null,
): TransferOutcome | null {
  if (!endReason) return null; // no record yet: still attempted
  if (endReason.toUpperCase() !== "CALL_TRANSFER") return "not_transferred";
  const s = (legStatus ?? "").toLowerCase().replace(/[\s-]+/g, "_");
  if (/^(answered|connected|completed|success(ful)?|bridged)$/.test(s)) return "connected";
  if (/^(busy|user_busy)$/.test(s)) return "busy";
  if (/^(no_answer|not_answered|unanswered|ring_timeout|timeout|timed_out)$/.test(s))
    return "unanswered";
  if (/^(rejected|declined|call_rejected)$/.test(s)) return "rejected";
  if (/^(failed|failure|canceled|cancelled|error)$/.test(s)) return "failed";
  return "initiated";
}

/**
 * The customer's team destination for this agent: the number when human transfer is on and the
 * number is valid, and whether it is the verified one. Read at the moment of the call, so a
 * changed number or switch takes effect on the next handoff without rebuilding the agent.
 */
export async function transferDestinationFor(
  db: Client,
  scope: { organizationId: string; agentConfigId: string; businessId: string },
): Promise<TransferDestination> {
  const [{ data: agent, error }, { data: business, error: bizError }] = await Promise.all([
    db
      .from("agent_configs")
      .select("organization_id, capabilities, transfer_number, transfer_verified_number")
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
  if (!agent || agent.organization_id !== scope.organizationId) return NO_DESTINATION;
  const caps = (agent.capabilities ?? {}) as Record<string, boolean>;
  if (!TRANSFER_KEYS.some((k) => caps[k] === true) || !agent.transfer_number) return NO_DESTINATION;
  const country = business?.organization_id === scope.organizationId ? business.country : null;
  const number = normalizeCustomerPhone(agent.transfer_number, country ?? "IN");
  if (!number) return NO_DESTINATION;
  return { number, verified: agent.transfer_verified_number === number };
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

/** The transfer state of the call's lead: its latest attempt's result and how many were started. */
export interface TransferState {
  outcome: string | null;
  attempts: number;
}

/**
 * The attempt count the agent sent back (its handoff_transfer_attempt variable, which only
 * ClickAI sets). Missing means 0: an agent built before the variable can still make a first
 * transfer, never a retry. Anything that is not a whole number never matches a lead.
 */
export function parseTransferAttempt(v: unknown): number {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!s) return 0;
  return /^\d{1,4}$/.test(s) ? Number(s) : -1;
}

/**
 * Reads the saved lead's transfer state. Null on any error (for example the database before
 * 20261216090000): the caller then starts no transfer and records nothing; the enquiry stays.
 */
export async function transferStateOf(
  db: Client,
  leadId: string,
  organizationId: string,
): Promise<TransferState | null> {
  try {
    const { data, error } = await db
      .from("leads")
      .select("transfer_outcome, transfer_attempts")
      .eq("id", leadId)
      .eq("organization_id", organizationId)
      .maybeSingle();
    if (error || !data) {
      if (error) console.error("handoff:transfer_state_failed", { error: error.message });
      return null;
    }
    return { outcome: data.transfer_outcome, attempts: data.transfer_attempts };
  } catch (err) {
    console.error("handoff:transfer_state_failed", { error: (err as Error).message });
    return null;
  }
}

/**
 * Starts the call's next transfer on its already-saved lead, right before ClickAI tells the agent
 * to transfer: moves it to "attempted" and counts the attempt (transfer_attempts).
 *
 * Only a request that carries the lead's current count (`sentAttempt`, the count ClickAI last
 * gave the agent) and finds the lead waiting starts one: a first transfer from not_attempted, a
 * retry only after the previous one was reported failed. A delayed duplicate of an earlier
 * request carries an older count, and a repeat while a transfer is under way finds it
 * "attempted": neither starts another. The update is conditional on the state that was read and
 * must change exactly one row, so of concurrent requests at most one starts a transfer. Every
 * attempt before the last therefore failed, and transfer_outcome is the latest attempt's.
 * Returns the count after this request, and whether this request started the transfer.
 */
export async function startTransferAttempt(
  db: Client,
  leadId: string,
  organizationId: string,
  state: TransferState,
  sentAttempt: number,
): Promise<{ started: boolean; attempts: number }> {
  const unchanged = { started: false, attempts: state.attempts };
  if (sentAttempt !== state.attempts) return unchanged;
  if (state.outcome !== "not_attempted" && state.outcome !== "failed") return unchanged;
  try {
    const { data, error } = await db
      .from("leads")
      .update({ transfer_outcome: "attempted", transfer_attempts: state.attempts + 1 })
      .eq("id", leadId)
      .eq("organization_id", organizationId)
      .eq("transfer_outcome", state.outcome)
      .eq("transfer_attempts", state.attempts)
      .select("id");
    if (error) console.error("handoff:start_attempt_failed", { error: error.message });
    return !error && data?.length === 1
      ? { started: true, attempts: state.attempts + 1 }
      : unchanged;
  } catch (err) {
    console.error("handoff:start_attempt_failed", { error: (err as Error).message });
    return unchanged;
  }
}

/**
 * Records that the transfer the agent was told to start failed (it is still on the call and says
 * so). Only the attempt under way, named by its count: a delayed failure report of an earlier
 * attempt never marks a later one failed, and a repeated report changes nothing. Conditional, like
 * startTransferAttempt. Returns whether this request recorded it; errors only mean not recorded.
 */
export async function recordTransferFailed(
  db: Client,
  leadId: string,
  organizationId: string,
  state: TransferState,
  sentAttempt: number,
): Promise<boolean> {
  if (state.outcome !== "attempted" || sentAttempt !== state.attempts) return false;
  try {
    const { data, error } = await db
      .from("leads")
      .update({ transfer_outcome: "failed" })
      .eq("id", leadId)
      .eq("organization_id", organizationId)
      .eq("transfer_outcome", "attempted")
      .eq("transfer_attempts", state.attempts)
      .select("id");
    if (error) console.error("handoff:record_failed_failed", { error: error.message });
    return !error && data?.length === 1;
  } catch (err) {
    console.error("handoff:record_failed_failed", { error: (err as Error).message });
    return false;
  }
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
        // Never transfer_outcome: a concurrent request may have started a transfer since the read,
        // and only startTransferAttempt / recordTransferFailed change one, conditionally.
        ...handoff,
        ...(e.reason ? { unanswered_reason: e.reason.slice(0, 200) } : {}),
        enquiry_question: question.slice(0, 2000) || null,
        ...(existing.name ? {} : e.name ? { name: e.name } : {}),
        ...(existing.phone ? {} : e.phone ? { phone: e.phone } : {}),
      })
      .eq("id", e.leadId)
      .eq("organization_id", e.organizationId);
    if (error) return transient(error) ? "retry" : "failed";
    // The call's first handoff on a lead another tool created (a callback): it starts waiting.
    // Only while still unset, so it never overwrites a state written meanwhile. The enquiry is
    // saved either way; without the state no transfer starts (transferStateOf).
    if (existing.transfer_outcome === null) {
      const { error: stateError } = await db
        .from("leads")
        .update({ transfer_outcome: e.outcome })
        .eq("id", e.leadId)
        .eq("organization_id", e.organizationId)
        .is("transfer_outcome", null);
      if (stateError) console.error("handoff:initial_state_failed", { error: stateError.message });
    }
    return "saved";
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
    transfer_outcome: e.outcome,
  });
  if (!error) return "saved";
  // Another request saved this call's lead first: go round and update it.
  return (error as { code?: string }).code === "23505" || transient(error) ? "retry" : "failed";
}
